import re,os
d=os.path.dirname(os.path.abspath(__file__)); root=os.path.dirname(d)
src=open(d+'/worker.src.js').read()
eng=open(root+'/engine.js').read()
kec=open(root+'/keccak.js').read().replace("'use strict';","")
src=src.replace('/*__ENGINE__*/','const E=(function(){var module={exports:{}},exports=module.exports;\n'+eng+'\nreturn module.exports;}).call({});',1)
src=src.replace('/*__KECCAK__*/','const KECCAK=(function(){var module={exports:{}},exports=module.exports;\n'+kec+'\nreturn module.exports;})();',1)
open(d+'/worker.js','w').write(src)
print(len(src))
