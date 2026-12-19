import zstandard, struct, sys, json, os

def load_gdc(path):
    raw=open(path,'rb').read()
    assert raw[:4]==b'GDSC', raw[:4]
    ver, usize = struct.unpack_from('<II', raw, 4)
    d=zstandard.ZstdDecompressor().decompress(raw[12:])
    assert len(d)==usize, (len(d),usize)
    return d

def parse(d):
    n_id,n_const,n_line,n_tok=struct.unpack_from('<4I',d,0)
    p=16
    ids=[]
    for i in range(n_id):
        l=struct.unpack_from('<I',d,p)[0]; p+=4
        s=''.join(chr(struct.unpack_from('<I',d,p+4*j)[0]^0xb6b6b6b6) for j in range(l))
        p+=4*l; ids.append(s)
    consts=[]
    TYPES={0:'NIL',1:'BOOL',2:'INT',3:'FLOAT',4:'STRING',5:'VEC2',6:'VEC2I',7:'RECT2',8:'RECT2I',9:'VEC3',10:'VEC3I',11:'XFORM2D',12:'VEC4',13:'VEC4I',14:'PLANE',15:'QUAT',16:'AABB',17:'BASIS',18:'XFORM3D',19:'PROJ',20:'COLOR',21:'SNAME',22:'NODEPATH',23:'RID',24:'OBJECT',25:'CALLABLE',26:'SIGNAL',27:'DICT',28:'ARRAY',29:'PBYTE',30:'PINT32',31:'PINT64',32:'PF32',33:'PF64',34:'PSTR',35:'PVEC2',36:'PVEC3',37:'PCOLOR',38:'PVEC4'}
    FLAG64=1<<16
    for i in range(n_const):
        t=struct.unpack_from('<I',d,p)[0]; p+=4
        base=t&0xff; f64=bool(t&FLAG64)
        if base==0: v=None
        elif base==1: v=bool(struct.unpack_from('<I',d,p)[0]); p+=4
        elif base==2:
            if f64: v=struct.unpack_from('<q',d,p)[0]; p+=8
            else: v=struct.unpack_from('<i',d,p)[0]; p+=4
        elif base==3:
            if f64: v=struct.unpack_from('<d',d,p)[0]; p+=8
            else: v=struct.unpack_from('<f',d,p)[0]; p+=4
        elif base in (4,21,22):
            l=struct.unpack_from('<I',d,p)[0]; p+=4
            v=d[p:p+l].decode('utf-8','replace'); p+=(l+3)//4*4
        elif base in (29,30,31,32,33,34,35,36,37,38):
            l=struct.unpack_from('<I',d,p)[0]; p+=4
            esz={29:1,30:4,31:8,32:4,33:8,34:4,35:8,36:12,37:16,38:16}[base]
            v=('PACKED',base,l); p+=l*esz
        elif base in (5,6,7,8,9,10,12,13,14,15,16,20):
            comps={5:2,6:2,7:4,8:4,9:3,10:3,12:4,13:4,14:4,15:4,16:6,20:4}[base]
            n=comps*(2 if (f64 and base in (5,7,9,12,14,15,16,20)) else 4)
            v=d[p:p+n].hex(); p+=n
        else:
            raise Exception(f'unknown variant type {base} at {p-4}')
        consts.append((TYPES.get(base,str(base))+('64' if f64 else ''), v))
    # skip line table: n_line * 16 bytes (4 u32 each)
    p += n_line*16
    toks=[]
    for i in range(n_tok):
        t,line=struct.unpack_from('<II',d,p); p+=8
        typ=t&0xff; data=t>>8
        toks.append((typ,data,line))
    assert p==len(d), (p,len(d),n_id,n_const,n_line,n_tok)
    return ids,consts,toks

TOK={}
# fill known
TOK.update({
0x81:'ANNOTATION',0x82:'IDENT',0x83:'CONST',
})
if __name__=='__main__':
    path=sys.argv[1]
    d=load_gdc(path)
    ids,consts,toks=parse(d)
    print('ids:',ids)
    print('consts:',consts)
    print('n tokens',len(toks))
    cur=None
    for typ,data,line in toks:
        if line!=cur:
            print(f'\n{line:4d}: ',end='')
            cur=line
        name=TOK.get(typ)
        if typ==0x82:
            s=ids[data] if data<len(ids) else f'?id{data}'
            print(s,end=' ')
        elif typ==0x83:
            s=repr(consts[data][1]) if data<len(consts) else f'?c{data}'
            print(s,end=' ')
        elif name:
            print(f'[{name}]',end=' ')
        else:
            print(f'<{typ:02x}:{data}>',end=' ')
    print()
