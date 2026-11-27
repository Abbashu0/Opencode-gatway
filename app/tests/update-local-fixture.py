import os, subprocess, tempfile, pathlib, shutil
root=pathlib.Path(__file__).resolve().parents[2]
d=pathlib.Path(tempfile.mkdtemp(prefix='oc-update-fixture-')); origin=d/'origin.git'; writer=d/'writer'; reader=d/'reader'
def cmd(*args,cwd=None,input=None):
 return subprocess.run(args,cwd=cwd,input=input,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,check=True,timeout=30)
cmd('git','init','--bare',str(origin));cmd('git','clone',str(origin),str(writer));cmd('git','config','user.name','Fixture',cwd=writer);cmd('git','config','user.email','fixture@example.invalid',cwd=writer)
shutil.copy2(root/'update.cmd',writer/'update.cmd');(writer/'app').mkdir();(writer/'.gitignore').write_text('/app/data/\n');(writer/'app'/'version.txt').write_text('v1');cmd('git','add','.',cwd=writer);cmd('git','commit','-m','fixture initial',cwd=writer);cmd('git','push','-u','origin','HEAD',cwd=writer);cmd('git','clone',str(origin),str(reader));(reader/'app'/'data').mkdir();(reader/'app'/'data'/'usage.json').write_text('{"requests":123}');(reader/'app'/'data'/'install-ready').write_text('ready')
(writer/'app'/'version.txt').write_text('v2');cmd('git','add','.',cwd=writer);cmd('git','commit','-m','fixture update',cwd=writer);cmd('git','push',cwd=writer)
r=cmd('cmd','/c','update.cmd',cwd=reader,input='\n');assert (reader/'app'/'version.txt').read_text()=='v2',r.stdout;assert (reader/'app'/'data'/'usage.json').read_text()=='{"requests":123}';assert not (reader/'app'/'data'/'install-ready').exists()
(reader/'app'/'version.txt').write_text('local edit');r=subprocess.run(['cmd','/c','update.cmd'],cwd=reader,input='\n',text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=30);assert r.returncode!=0 and (reader/'app'/'version.txt').read_text()=='local edit',r.stdout
print('PASS: fast-forward update preserved local usage; tracked edits blocked safely')
print('Fixture:',d)
