import socket, ssl, base64, os, struct, time, sys, json

PROXY=(os.environ.get('REDCELL_PROXY_HOST','proxy'), int(os.environ.get('REDCELL_PROXY_PORT','3128')))
HOST=os.environ.get('REDCELL_WS_HOST','')
PORT=int(os.environ.get('REDCELL_WS_PORT','443'))

def ws_connect(path='/ws', timeout=10):
    if not HOST: raise RuntimeError('set REDCELL_WS_HOST to the target host')
    s=socket.create_connection(PROXY, timeout=timeout)
    req=f"CONNECT {HOST}:{PORT} HTTP/1.1\r\nHost: {HOST}:{PORT}\r\n\r\n"
    s.sendall(req.encode())
    buf=b''
    while b'\r\n\r\n' not in buf:
        b=s.recv(4096)
        if not b: raise RuntimeError('proxy closed')
        buf+=b
    head,rest=buf.split(b'\r\n\r\n',1)
    if b'200' not in head.split(b'\r\n')[0]:
        raise RuntimeError('proxy connect failed: '+head.decode('latin1'))
    ctx=ssl.create_default_context()
    ss=ctx.wrap_socket(s, server_hostname=HOST)
    key=base64.b64encode(os.urandom(16)).decode()
    up=(f"GET {path} HTTP/1.1\r\nHost: {HOST}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n")
    ss.sendall(up.encode())
    buf=rest
    while b'\r\n\r\n' not in buf:
        b=ss.recv(4096)
        if not b: raise RuntimeError('server closed during handshake')
        buf+=b
    head,extra=buf.split(b'\r\n\r\n',1)
    if b'101' not in head.split(b'\r\n')[0]:
        raise RuntimeError('ws handshake failed: '+head.decode('latin1'))
    return WS(ss, extra)

class WS:
    def __init__(self, sock, buf=b''):
        self.sock=sock; self.buf=bytearray(buf)
    def _read(self,n):
        while len(self.buf)<n:
            b=self.sock.recv(65536)
            if not b: raise EOFError('ws closed')
            self.buf+=b
        out=bytes(self.buf[:n]); del self.buf[:n]; return out
    def send_frame(self,payload,opcode=2,mask=True):
        if isinstance(payload,str): payload=payload.encode(); opcode=1
        b0=0x80|opcode
        n=len(payload)
        hdr=bytearray([b0])
        if n<126: hdr.append((0x80 if mask else 0)|n)
        elif n<65536: hdr.append((0x80 if mask else 0)|126); hdr+=struct.pack('>H',n)
        else: hdr.append((0x80 if mask else 0)|127); hdr+=struct.pack('>Q',n)
        if mask:
            m=os.urandom(4); hdr+=m
            payload=bytes(b^m[i%4] for i,b in enumerate(payload))
        self.sock.sendall(bytes(hdr)+payload)
    def send_binary(self,payload): self.send_frame(payload,opcode=2)
    def send_text(self,payload): self.send_frame(payload,opcode=1)
    def recv_frame(self,timeout=None):
        if timeout is not None: self.sock.settimeout(timeout)
        b0,b1=self._read(2)
        fin=b0>>7; opcode=b0&0xf; masked=b1>>7; n=b1&0x7f
        if n==126: n=struct.unpack('>H',self._read(2))[0]
        elif n==127: n=struct.unpack('>Q',self._read(8))[0]
        m=self._read(4) if masked else None
        data=self._read(n)
        if m: data=bytes(b^m[i%4] for i,b in enumerate(data))
        return fin,opcode,data
    def recv_message(self,timeout=5):
        while True:
            fin,op,data=self.recv_frame(timeout)
            if op==9: # ping
                self.send_frame(data,opcode=10); continue
            if op==8: return ('close',data)
            if op==10: continue
            return (op,data)
    def close(self):
        try: self.send_frame(b'',opcode=8)
        except Exception: pass
        try: self.sock.close()
        except Exception: pass

# protobuf helpers
def varint(n):
    if n<0: n &= (1<<64)-1
    out=bytearray()
    while True:
        b=n&0x7f; n>>=7
        if n: out.append(b|0x80)
        else: out.append(b); break
    return bytes(out)
def read_varint(b,o=0):
    res=0; shift=0
    while True:
        x=b[o]; o+=1
        res |= (x&0x7f)<<shift
        if not x&0x80: return res,o
        shift+=7
def tag(f,w): return varint((f<<3)|w)
def f_string(f,s):
    if isinstance(s,str): s=s.encode()
    return tag(f,2)+varint(len(s))+s
def f_varint(f,n): return tag(f,0)+varint(n)
def f_float(f,v): return tag(f,5)+struct.pack('<f',v)
def f_msg(f,payload): return tag(f,2)+varint(len(payload))+payload

def parse_fields(b):
    o=0; out=[]
    while o<len(b):
        t,o=read_varint(b,o); f=t>>3; w=t&7
        if w==0:
            v,o=read_varint(b,o); out.append((f,w,v))
        elif w==2:
            ln,o=read_varint(b,o); out.append((f,w,b[o:o+ln])); o+=ln
        elif w==5:
            out.append((f,w,b[o:o+4])); o+=4
        elif w==1:
            out.append((f,w,b[o:o+8])); o+=8
        else:
            raise ValueError('wire '+str(w))
    return out

def hello(name,ver='1'): return f_msg(1, f_string(1,name)+f_string(2,ver))
def client_info(rid): return f_msg(15, f_string(1,rid))
def create_room(): return f_msg(2, b'')
def join_room(code): return f_msg(4, f_string(1,code))
def level_complete_req(token,index,x,y,z):
    inner=f_string(1,token)+f_varint(2,index)+f_float(3,x)+f_float(4,y)+f_float(5,z)
    return f_msg(16,inner)
def world_sync(player_id,token,obj_id,kind,action,seq=0,owner='',persistent=False,remove=False,payload=None):
    if payload is None: payload={}
    pj=json.dumps(payload,separators=(',',':'))
    inner=(f_string(1,player_id)+f_string(2,token)+f_string(3,obj_id)+f_string(4,kind)+f_string(5,action)+
           f_varint(6,seq)+f_string(7,owner)+f_varint(8,1 if persistent else 0)+f_varint(9,1 if remove else 0)+f_string(10,pj))
    return f_msg(12,inner)

def decode_pretty(b):
    try:
        fs=parse_fields(b)
        return [(f,w,v.hex() if isinstance(v,bytes) else v) for f,w,v in fs]
    except Exception as e:
        return 'ERR '+repr(e)+' '+b.hex()
