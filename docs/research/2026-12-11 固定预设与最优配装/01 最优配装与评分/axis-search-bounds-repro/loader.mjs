import {registerHooks,stripTypeScriptTypes} from 'node:module';
import {readFileSync,existsSync} from 'node:fs';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {resolve as resolvePath} from 'node:path';
const pkgs = resolvePath(process.env.PACKAGES);
registerHooks({
resolve(spec,ctx,next){
 if(spec.startsWith('@xivgear/')){
   const [_,name,...rest]=spec.split('/');
   return {shortCircuit:true,url:pathToFileURL(pkgs+'/'+name+'/src/'+rest.join('/')+'.ts').href};
 }
 if (ctx.parentURL?.startsWith('file:') && spec.startsWith('.') && !spec.endsWith('.ts')){
    const url=new URL(spec+'.ts',ctx.parentURL);
    if(existsSync(url))return {shortCircuit:true,url:url.href};
 }
 return next(spec,ctx)
},
load(url,ctx,next){
 if(url.startsWith('file:') && url.endsWith('.ts') && fileURLToPath(url).startsWith(pkgs+'/')){
   let src=stripTypeScriptTypes(readFileSync(fileURLToPath(url),'utf8'),{mode:'transform'});
   let rx=/^import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"];?/gm;
   const code=src.replace(rx,'').replace(/\/\*[\s\S]*?\*\//g,'').replace(/\/\/[^\n]*/g,'');
   src=src.replace(rx,(line,imports,location)=>{
       let dep = location.startsWith('@xivgear/') ? pkgs+'/'+location.replace('@xivgear/','').replace('/','/src/')+'.ts' : location.startsWith('.') ? fileURLToPath(new URL(location+'.ts',url)) : null;
       let types=new Set();
       if (dep && existsSync(dep)) {
         const ds=readFileSync(dep,'utf8');
         const runtime=new Set([...ds.matchAll(/export (?:abstract )?(?:class|enum|function|const|let|var) (\w+)/g)].map(m=>m[1]));
         types=new Set([...ds.matchAll(/export (?:interface|type) (\w+)/g)].map(m=>m[1]).filter(n=>!runtime.has(n)));
       }
       const used=imports.split(',').map(i=>i.trim()).filter(i=>i && new RegExp("\\b"+i.split(/\s+as\s+/).pop()+"\\b").test(code) && !types.has(i.split(/\s+as\s+/)[0]));
       return used.length?"import {"+used.join(',')+"} from "+JSON.stringify(location)+";":'';
   })
   return {shortCircuit:true,format:'module',source:src}
 }
 return next(url,ctx)
}
});
