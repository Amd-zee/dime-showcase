import {execFileSync} from 'node:child_process';
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',windowsHide:true});
const files=git('diff','--cached','--name-only','--diff-filter=ACMR','-z').split('\0').filter(Boolean);
const findings=[];
for(const file of files){
 if(/(^|\/)(\.local|\.gradle-local|node_modules|\.git|\.railway|\.supabase)\//.test(file)||/(^|\/)\.env(?!\.example$)/.test(file)||/\.(apk|jks|keystore|p12|pfx|pem|key)$/.test(file)){
  findings.push({file,rule:'private/generated path'});continue;
 }
 if(!/\.(ts|tsx|js|mjs|json|md|txt|yml|yaml|sql|ps1|properties|gradle|xml|html)$/.test(file))continue;
 const value=git('show',':'+file);
 const patterns={privateKey:/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,supabase:/sb[p_](?:_|secret_)[A-Za-z0-9_-]{24,}/,
  github:/gh[pousr]_[A-Za-z0-9_]{30,}/,jwt:/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,}/,
  serializedBearer:/"(?:token|access_token|refresh_token)"\s*:\s*"[A-Za-z0-9_-]{40,}"/};
 for(const[rule,pattern]of Object.entries(patterns))if(pattern.test(value))findings.push({file,rule});
}
console.log(JSON.stringify({filesScanned:files.length,findings}));
if(findings.length)process.exitCode=1;
