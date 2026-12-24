// Trimmed from the app's bundle 19.56994.1 (index.chunk-pdpp73nc.js): the places patch.js edits for a chat's start and
// move, with only the code between them that makes them run. The last lines are the updater's, so the patch completes.
class Manager{constructor(e){this.deps=e,this.outputStyleAuthoring=new ege({refreshOutputStyles:(...e)=>this.refreshOutputStyles(...e)})}
async buildStartSdkOptions(e){let{sessionId:n,options:r,existingSession:i}=e;let[{env:fr,secrets:pr},H]=await Promise.all([Fe.y(F,"build_env",this.deps.buildSessionEnv(n,u,!0,{unattended:e.unattended})),Promise.resolve(Hs)]);
let fi={sessionId:n},pi=this.deps.cliOAuthTokenKeeper().trackCliOAuthToken(H,{...fi,spawnToken:typeof fr.CLAUDE_CODE_OAUTH_TOKEN=="string"?fr.CLAUDE_CODE_OAUTH_TOKEN:void 0,everyday:Lr});
let $={cwd:et,model:!Ye&&r.model||Ri.send||"default",getOAuthToken:pi,getHostAuthToken:pt.i({spawnEnv:fr,survivor:void 0})};
if(Old){let t=fr;$.getOAuthToken=this.deps.cliOAuthTokenKeeper().trackCliOAuthToken(H,{...fi,spawnToken:t.CLAUDE_CODE_OAUTH_TOKEN,everyday:!1})}return $}
getStorageDir(){return!this.deps.state.currentAccountId||!this.deps.state.currentOrgId?null:(0,Z.join)(this.deps.userDataPath(),this.deps.baseDir(),this.deps.state.currentAccountId,this.deps.state.currentOrgId)}}
function Vq(){return!0}var Uq={installed:Vq(),disabledByPolicy:!1};
