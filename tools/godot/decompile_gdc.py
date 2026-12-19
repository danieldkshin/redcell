import sys, os, glob
sys.path.insert(0,'.')
from parse_gdc import load_gdc,parse
M={0x81:'@',0x82:'',0x83:'',0x84:'<',0x85:'<=',0x86:'>',0x87:'>=',0x88:'==',0x89:'!=',0x8a:'and',0x8b:'or',0x8c:'not',0x8f:'!',0x90:'&',0x91:'|',0x92:'~',0x94:'<<',0x95:'>>',0x96:'+',0x97:'-',0x98:'*',0x9a:'/',0x9b:'%',0x9c:'=',0x9d:'+=',0x9e:'-=',0x9f:'*=',0xa4:'>>=',0xa5:'&=',0xa6:'|=',0xa8:'if',0xa9:'elif',0xaa:'else',0xab:'for',0xac:'while',0xad:'break',0xae:'continue',0xaf:'pass',0xb0:'return',0xb1:'match',0xb3:'as',0xb4:'assert',0xb5:'await',0xb8:'class_name',0xb9:'const',0xba:'enum',0xbb:'extends',0xbc:'func',0xbd:'in',0xbe:'is',0xc0:'preload',0xc1:'null',0xc2:'signal',0xc3:'static',0xc6:'var',0xc7:'void',0xc9:'[',0xca:']',0xcb:'{',0xcc:'}',0xcd:'(',0xce:')',0xcf:',',0xd0:';',0xd1:'.',0xd3:'<D3>',0xd4:':',0xd5:'$',0xd6:'->',0xd7:'_',0xdb:'PI',0xdc:'TAU',0xdd:'INF'}
def decomp(path):
    d=load_gdc(path); ids,consts,toks=parse(d)
    out=[]
    cur=None
    for t,data,line in toks:
        if line!=cur:
            out.append(f'\n{line}: ')
            cur=line
        if t==0x82: s=ids[data]
        elif t==0x83:
            v=consts[data][1]
            s=repr(v)
        elif t==0x81: s='@'+ids[data]
        else: s=M.get(t, f'<{t:02x}:{data}>')
        out.append(s+' ')
    return ''.join(out)
if __name__=='__main__':
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    src = sys.argv[1] if len(sys.argv) > 1 else 'extracted'
    outdir = sys.argv[2] if len(sys.argv) > 2 else 'decomp'
    os.makedirs(outdir, exist_ok=True)
    n = 0
    for path in glob.glob(src.rstrip('/') + '/**/*.gdc', recursive=True):
        try: txt = decomp(path)
        except Exception as e:
            print('ERR', path, e); continue
        rel = os.path.relpath(path, src).replace('.gdc', '.gd')
        outp = os.path.join(outdir, rel)
        os.makedirs(os.path.dirname(outp), exist_ok=True)
        open(outp, 'w').write(txt)
        n += 1
    print(f'decompiled {n} scripts into {outdir}')
