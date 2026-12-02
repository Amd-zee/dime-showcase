import {spawnSync} from 'node:child_process';
const windows=process.platform==='win32';
const result=spawnSync(windows?'cmd.exe':'sh',windows?['/d','/c','android\\gradlew.bat -p android assembleDebug testDebugUnitTest --console=plain']:['android/gradlew','-p','android','assembleDebug','testDebugUnitTest','--console=plain'],{stdio:'inherit'});
process.exitCode=result.status??1;
