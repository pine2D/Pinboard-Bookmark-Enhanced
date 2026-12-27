// Isolated Chromium smoke: real settings/popup/reader/worker against a loopback
// API fixture. No credentials, profiles or remote services from the user.
import { guardProfile, startQa } from '../scripts/qa-session.mjs';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const root=fileURLToPath(new URL('../',import.meta.url));
// Blocks, in run order. PBP_RUNTIME_ONLY=<name part>[,<name part>...] runs only
// the blocks whose name contains one of the parts (case-insensitive); --list
// prints the names and exits. Neither set: every block runs. Each block's own connection needs are declared on its
// block() call and set up before every block (reset first), filtered or not, so one
// block run alone reaches the same verdict as in the full run.
const BLOCKS=[
  'archive explanation and JSON restore',
  'services: connect, save, reader',
  'native lists, favorites, summaries, archives and inline search',
  'web views and linkding rule tags',
  'access gateway form',
  'linkding sharing capability',
  'Karakeep create race',
  'linkding merge and server dates',
  'linkding multi-line Description',
  'linkding over-long tag',
  'linkding unknown Description',
  'linkding queued empty Description',
  'linkding restored draft for another URL',
  'linkding address typed after open',
  'linkding cleaned page address',
  'reader export metadata follows its bookmark',
  'reader slot rewrites keep the bookmark address',
  'reader transcript reload after a clock rollback',
  'reader handoff slot: linkding connection account',
  'reader handoff slot: Karakeep connection account',
  'linkding Description server semantics',
  'gateway probes',
  'settings Connect names the failure cause',
  'settings Disconnect',
  'switch isolation across open surfaces',
  'settings switch only after connecting',
  'settings tag panel follows the service',
  'settings appearance, shortcuts and reader reset',
  'archive log follows the bookmark connection',
  'linkding #fragment address saved without it',
  'linkding browsing checks',
  'linkding page information from the browser or the server',
  'linkding SingleFile after a new bookmark',
  'linkding changed elsewhere since loaded',
  'Karakeep changed elsewhere since loaded',
  'changed elsewhere: tag merges, both-sided edits, long tag lists',
  'settings quick return to the previous service',
  'settings connection state and copy',
  'settings DeepSeek extra guide and tool credentials',
];
// Self-check before any browser starts: the list above and the block() calls
// below must name exactly the same blocks, so a block added to one place only
// is an error here, not a silent skip under PBP_RUNTIME_ONLY.
{
  const registered=[...readFileSync(fileURLToPath(import.meta.url),'utf8').matchAll(/^\s*await block\('([^']+)'/gm)].map(match=>match[1]);
  const missing=registered.filter(name=>!BLOCKS.includes(name)), unregistered=BLOCKS.filter(name=>!registered.includes(name));
  if(missing.length||unregistered.length||new Set(BLOCKS).size!==BLOCKS.length||registered.length!==BLOCKS.length){
    console.error('BLOCKS and the block() calls differ. In block() only: '+JSON.stringify(missing)+'; in BLOCKS only: '+JSON.stringify(unregistered)+'; BLOCKS '+BLOCKS.length+', block() '+registered.length);
    process.exit(1);
  }
}
const only=(process.env.PBP_RUNTIME_ONLY||'').split(',').map(part=>part.trim().toLowerCase()).filter(Boolean);
const selected=name=>!only.length||only.some(part=>name.toLowerCase().includes(part));
if(process.argv.includes('--list')){console.log(BLOCKS.join('\n'));process.exit(0);}
if(only.length&&!BLOCKS.some(selected)){console.error('PBP_RUNTIME_ONLY='+process.env.PBP_RUNTIME_ONLY+' matched no block; run with --list for the names');process.exit(2);}
const filterNote=only.length?'Only ran '+BLOCKS.filter(selected).length+'/'+BLOCKS.length+' blocks (PBP_RUNTIME_ONLY='+process.env.PBP_RUNTIME_ONLY+'): '+BLOCKS.filter(selected).join('; '):'';
if(filterNote)console.log(filterNote.replace('Only ran','Running only'));
const requireFromQa=createRequire(resolve(root,'.qa-scan/package.json'));
const {chromium}=requireFromQa('playwright');
const {PNG}=requireFromQa('pngjs');
startQa('bookmark-runtime', { blocks: BLOCKS.filter(selected) });
// Screenshots are evidence: keep them under $PBP_QA_REPORT_DIR, not the system temp dir.
const reportBase=process.env.PBP_QA_REPORT_DIR;
mkdirSync(reportBase,{recursive:true});
const evidenceDir=mkdtempSync(join(reportBase,'bookmark-service-runtime-evidence-'));
const records={linkding:new Map(),karakeep:new Map()}, requests=[], membership=new Set(), wire=[];
const raceCreates=new Map();
// The synthetic pages this server publishes. linkding's own scraper reads the
// same title and meta description, so a "server-scraped" value below comes
// from the page itself, never from the request the extension sent.
// /article-spa is a page whose script rewrites its title and description
// after loading: the browser shows the rewritten ones, linkding's scraper
// (no script) reads the served ones.
const pageMetadata=pathname=>pathname==='/article-meta'
  ?{title:'Meta article',description:'Server-scraped description'}
  :pathname==='/article-spa'?{title:'Served title',description:'Served description'}
  :pathname==='/article-recent'?{title:'Recent article',description:'Recent page description'}
  :{title:'Runtime article',description:null};
// Wire shapes verified 2026-11-23 against live --target temp containers
// (linkding v1.47.0 SQLite + postgres:18, Karakeep v0.34.1).
// linkding v1.47.0 serializer timestamps carry microseconds.
const serverNow=()=>new Date().toISOString().replace(/Z$/,'000Z');
// Karakeep 0.34.1 keeps modifiedAt in whole seconds (db/schema.ts
// modifiedAtField: integer mode "timestamp"), stamped by every bookmark
// update and by updateTags (trpc/routers/bookmarks.ts).
const karakeepNow=()=>new Date(Math.floor(Date.now()/1000)*1000).toISOString();
const list={id:'later1',name:'Read Later',description:'Pinboard Bookmark Enhanced: Read Later',icon:'\u{1F516}',parentId:null,type:'manual',query:null,public:false,hasCollaborators:false,userRole:'owner'};
let listCreated=false;
const privateLists=[],listMembers=new Set();
let searchWait=null, listsWait=null, unavailableList=null;
const bundle={id:3,name:'Reading',search:'',any_tags:'',all_tags:'',excluded_tags:'',filter_unread:'',filter_shared:'',order:0,
  date_created:'2026-10-01T00:00:00.000000Z',date_modified:'2026-10-01T00:00:00.000000Z'};
let holdLinkdingPatch = null;
// holdLinkdingCheck: {url, promise}: a linkding /check/ for that address waits on the promise.
let holdLinkdingCheck = null;
// holdLinkdingCreate: a promise every linkding create (POST bookmarks/) waits on before it is handled.
let holdLinkdingCreate = null;
// gate.linkding puts a Cloudflare Access-shaped gateway in front of /linkding/.
const gate={linkding:false}, acceptedKeys=new Set(['fixture-key']);
// linkding on PostgreSQL: Tag.name holds 64 characters (models.py; varchar
// counts characters). A longer tag (parse_tag_string splits at commas) fails
// the write, and Django with DEBUG off answers with its stock page
// (django/views/defaults.py server_error; linkding ships no 500.html).
// down: every linkding write meets the same page, whatever its tags.
const postgres={linkding:false}, down={linkding:false};
// checkDown: every linkding /check/ meets the stock 500 page (the duplicate check fails).
const checkDown={linkding:false};
// tagsDown.karakeep: attaching tags (POST bookmarks/<id>/tags) meets a 500 as
// Hono writes one with no app.onError (text/plain "Internal Server Error").
const tagsDown={karakeep:false};
const tooLongForPostgres=names=>postgres.linkding&&(names||[]).some(name=>String(name).split(',').some(part=>Array.from(part.trim()).length>64));
const DJANGO_500='\n<!doctype html>\n<html lang="en">\n<head>\n  <title>Server Error (500)</title>\n</head>\n<body>\n  <h1>Server Error (500)</h1><p></p>\n</body>\n</html>\n';
// Shared by the server's redirect/scrape handlers and the browser checks.
let origin, unreadOrigin;
const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  wire.push({method:req.method,path:url.pathname,hasCookie:!!req.headers.cookie});
  if(url.pathname.startsWith('/linkding/bookmarks')||url.pathname.startsWith('/karakeep/dashboard/')){
    res.setHeader('Content-Type','text/html');
    res.end(req.headers.authorization||req.headers['cf-access-client-id']?'unexpected API credentials':'Bookmark web UI');
    return;
  }
  const probe=url.pathname.match(/^\/probe\/([a-z]+)\/api\//);
  if(probe){
    // Hand-written gateway shapes (design section 5); the redirect target must never be requested.
    const kind=probe[1];
    if(kind==='redirect'){res.writeHead(302,{Location:origin+'/cdn-cgi/access/login/probe'});res.end();return;}
    if(kind==='challenge'){res.writeHead(403,{'Content-Type':'text/html; charset=UTF-8','cf-mitigated':'challenge'});res.end('<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title></head><body></body></html>');return;}
    if(kind==='basic'){res.writeHead(401,{'Content-Type':'text/plain','WWW-Authenticate':'Basic realm="Restricted"'});res.end('Unauthorized');return;}
    if(kind==='denied'){res.writeHead(403,{'Content-Type':'text/html'});res.end('<html><body>Forbidden</body></html>');return;}
    // Karakeep's own token rejection shape (Hono default text/plain).
    if(kind==='plain'){res.writeHead(401,{'Content-Type':'text/plain;charset=UTF-8'});res.end('Unauthorized');return;}
    if(kind==='page'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end('<html><title>Sign in</title></html>');return;}
    // A URL that reaches some other web server: Django 6.0's stock not-found page (DEBUG off).
    if(kind==='notfound'){res.writeHead(404,{'Content-Type':'text/html; charset=utf-8'});res.end('\n<!doctype html>\n<html lang="en">\n<head>\n  <title>Not Found</title>\n</head>\n<body>\n  <h1>Not Found</h1><p>The requested resource was not found on this server.</p>\n</body>\n</html>\n');return;}
    // The connection drops before any answer (what the browser also reports for a bad certificate).
    if(kind==='drop'){req.socket.destroy();return;}
    // No answer within the client's deadline; closed later so shutdown is not held.
    if(kind==='hang'){setTimeout(()=>req.socket.destroy(),3000);return;}
    if(kind==='headers'){
      if(req.headers['x-probe-gateway']==='probe-value'){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({theme:'auto',enable_sharing:false,permanent_notes:false,version:'1.47.0'}));}
      else{res.writeHead(400).end();}
      return;
    }
    res.writeHead(404).end();return;
  }
  if(url.pathname.startsWith('/article')) {const meta=pageMetadata(url.pathname);res.setHeader('Content-Type','text/html');res.end('<html><head><title>'+meta.title+'</title>'+(meta.description?'<meta name="description" content="'+meta.description+'">':'')+(url.pathname==='/article-spa'?'<script>document.title="Browser title";document.querySelector(\'meta[name="description"]\').content="Browser description";</script>':'')+'</head><body><article><h1>'+meta.title+'</h1><p>'+('Public synthetic article for a local extension test. '.repeat(80))+'</p></article></body></html>');return;}
  const service=url.pathname.startsWith('/linkding/')?'linkding':'karakeep';
  if(service==='linkding'&&gate.linkding&&(req.headers['cf-access-client-id']!=='fixture-cf-id'||req.headers['cf-access-client-secret']!=='fixture-cf-secret')){
    res.writeHead(302,{Location:origin+'/cdn-cgi/access/login/fixture'});res.end();return;
  }
  const path=url.pathname.replace(/^\/(?:linkding|karakeep)\/api(?:\/v1)?\//,'');
  let body='';for await(const chunk of req)body+=chunk;
  let data;try{data=body?JSON.parse(body):{};}catch{res.writeHead(400).end();return;}
  requests.push({service,path,query:url.search,method:req.method,data});
  const reply=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(status===204?'':JSON.stringify(value));};
  const serverError=()=>{res.writeHead(500,{'Content-Type':'text/html; charset=utf-8'});res.end(DJANGO_500);};
  const scheme=service==='linkding'?'Token ':'Bearer ';
  // Token rejections as each server writes them: linkding through DRF
  // (TokenAuthentication: JSON detail plus a Token challenge), Karakeep 0.34.1
  // through a Hono HTTPException with no app.onError (middlewares/auth.ts:
  // the message as text/plain;charset=UTF-8).
  if(![...acceptedKeys].some(key=>req.headers.authorization===scheme+key)){
    if(service==='karakeep'){res.writeHead(401,{'Content-Type':'text/plain;charset=UTF-8'});res.end('Unauthorized');}
    else{res.writeHead(401,{'Content-Type':'application/json','WWW-Authenticate':'Token'});res.end(JSON.stringify({detail:'Invalid token.'}));}
    return;
  }
  const store=records[service];
  // linkding v1.47 (website_loader): metadata of a page this server publishes,
  // under either loopback name; anything else could not be fetched, so the
  // scraper finds nothing.
  const scrapeMetadata=raw=>{try{const page=new URL(raw);if([origin,unreadOrigin].includes(page.origin)&&page.pathname.startsWith('/article'))return pageMetadata(page.pathname);}catch{}return {title:null,description:null};};
  // serializers.py BookmarkSerializer: every field, the archive link falling
  // back to a capture at date_added, website_* always null.
  const serialize=row=>{const added=Date.parse(row.date_added);return {id:row.id,url:row.url,title:row.title,description:row.description,notes:row.notes,
    web_archive_snapshot_url:row.web_archive_snapshot_url?row.web_archive_snapshot_url:(Number.isFinite(added)?'https://web.archive.org/web/'+new Date(added).toISOString().replace(/[-:T]/g,'').slice(0,14)+'/'+row.url:null),
    favicon_url:null,preview_image_url:null,is_archived:row.is_archived,unread:row.unread,shared:row.shared,tag_names:row.tag_names,date_added:row.date_added,date_modified:row.date_modified,website_title:null,website_description:null};};
  if(path==='user/profile/')return reply(200,{theme:'auto',bookmark_date_display:'relative',bookmark_link_target:'_blank',web_archive_integration:'disabled',tag_search:'strict',enable_sharing:true,enable_public_sharing:false,enable_favicons:false,display_url:false,permanent_notes:false,search_preferences:{},version:'1.47.0'});
  if(path==='users/me')return reply(200,{id:'u1',name:'Fixture',email:null,image:null,localUser:true});
  if(path.startsWith('bookmarks/check')){
    if(service==='linkding'&&checkDown.linkding)return serverError();
    if(service==='linkding'&&holdLinkdingCheck&&holdLinkdingCheck.url===url.searchParams.get('url'))await holdLinkdingCheck.promise;
    const row=[...store.values()].find(b=>(service==='linkding'?b.url:b.content?.url)===url.searchParams.get('url'));
    if(service!=='linkding')return reply(200,{bookmarkId:row===undefined?null:row.id});
    // routes.py check(): the page's metadata is loaded whether or not it is saved.
    const meta=scrapeMetadata(url.searchParams.get('url'));
    const auto_tags=url.searchParams.get('url')===origin+'/article-rules'?['Study notes','reading','docs','Reading']:[];
    return reply(200,{bookmark:row?serialize(row):null,metadata:{url:url.searchParams.get('url'),title:meta.title,description:meta.description,preview_image:null},auto_tags});
  }
  if(path==='tags/'||path==='tags')return reply(200,service==='linkding'?{count:0,next:null,previous:null,results:[]}:{tags:[],nextCursor:null});
  if(path==='bundles/')return reply(200,{count:1,next:null,previous:null,results:[bundle]});
  if(path==='bundles/3/')return reply(200,bundle);
  if(url.searchParams.get('q')==='slow'&&searchWait)await searchWait;
  if(path==='bookmarks/search')return reply(200,{bookmarks:[...store.values()],nextCursor:null});
  if(path==='lists'&&req.method==='GET'){
    if(listsWait)await listsWait;
    return reply(200,{lists:[...privateLists,...(listCreated?[list]:[])]});
  }
  const listPath=/^lists\/([^/]+)(?:\/bookmarks\/([^/]+))?$/.exec(path);
  const selectedList=listPath&&privateLists.find(item=>item.id===listPath[1]);
  if(selectedList){
    if(req.method==='GET'&&!listPath[2])return reply(200,selectedList);
    if(!listPath[2]||!['PUT','DELETE'].includes(req.method))return reply(400);
    if(unavailableList===selectedList.id)return reply(503);
    const key=selectedList.id+'/'+listPath[2];
    if(req.method==='PUT')listMembers.add(key);else listMembers.delete(key);
    return reply(204);
  }
  if(path==='lists'&&req.method==='POST'){listCreated=true;return reply(201,list);}
  if(path==='lists/later1')return reply(200,list);
  if(path.startsWith('lists/later1/bookmarks/')){
    if(req.method==='PUT')membership.add(path.split('/').pop());else membership.delete(path.split('/').pop());return reply(204);
  }
  if(/^bookmarks\/?$/.test(path)){
    // queries.py query_bookmarks: newest first unless the request sorts otherwise.
    if(req.method==='GET'){
      if(service!=='linkding')return reply(200,{bookmarks:[...store.values()],nextCursor:null});
      const results=[...store.values()].filter(item=>!item.is_archived)
        .sort((a,b)=>(Date.parse(b.date_added)||0)-(Date.parse(a.date_added)||0)).map(serialize);
      return reply(200,{count:results.length,next:null,previous:null,results});
    }
    const race=raceCreates.get(service+':'+data.url);
    if(race){store.set(String(race.record.id),structuredClone(race.record));return reply(race.status,race.record);}
    if(service==='linkding'&&holdLinkdingCreate)await holdLinkdingCreate;
    if(service==='linkding'){
      // linkding v1.47.0 POST (serializers.py create, services/bookmarks.py):
      // an existing URL is merged into (201, same id, date_added kept, tags
      // replaced); omitted fields take the model defaults. Unless the query
      // has disable_scraping, the server then fills an empty title and an
      // empty Description from the page it fetches itself.
      const now=serverNow(),found=[...store.values()].find(b=>b.url===data.url);
      // services/bookmarks.py: merging into an existing URL fails in
      // update_bookmark before anything is saved; a new bookmark is saved
      // before its tags, outside a transaction, and stays without them.
      const tagError=tooLongForPostgres(data.tag_names);
      if(down.linkding||tagError&&found)return serverError();
      const row=found||{id:Math.max(0,...[...store.keys()].map(Number).filter(Number.isFinite))+1,url:data.url,web_archive_snapshot_url:null,is_archived:false,date_added:now};
      Object.assign(row,{title:data.title===undefined?'':data.title,description:data.description===undefined?'':data.description,notes:data.notes===undefined?'':data.notes,
        unread:data.unread===undefined?false:data.unread,shared:data.shared===undefined?false:data.shared,tag_names:tagError||data.tag_names===undefined?[]:data.tag_names,date_modified:now});
      if(!url.searchParams.has('disable_scraping')){
        const meta=scrapeMetadata(row.url);
        if(!row.title)row.title=meta.title===null?'':meta.title;
        if(!row.description)row.description=meta.description===null?'':meta.description;
      }
      store.set(String(row.id),row);
      if(tagError)return serverError();
      return reply(201,serialize(row));
    }
    const existing=[...store.values()].find(b=>b.content?.url===data.url);
    if(existing)return reply(200,{...existing,alreadyExists:true});
    const id='b'+(store.size+1);
    const createdAt='2026-10-01T00:00:00.000Z';
    // Hand-authored Karakeep 0.34.1 API record schema (verified 2026-11-23), independently filled from HTTP input.
    const row={id,firstCreatedAt:createdAt,createdAt,modifiedAt:karakeepNow(),title:data.title===undefined?null:data.title,archived:false,favourited:data.favourited===true,taggingStatus:'pending',summarizationStatus:'pending',embeddingStatus:'pending',note:data.note===undefined?null:data.note,summary:null,source:data.source===undefined?'api':data.source,userId:'u1',tags:[],content:{type:'link',url:data.url,title:'Site title',description:null,imageUrl:null,favicon:null,htmlContent:null,readerViewStatus:null,readerViewScore:null,preferredPreview:'reader_view',crawledAt:null,crawlStatus:'pending',author:null,publisher:null,datePublished:null,dateModified:null},assets:[]};
    store.set(String(id),row);return reply(201,{...row,alreadyExists:false});
  }
  const id=path.split('/')[1],row=store.get(id);
  if(!row){
    if(service==='linkding')return reply(404,{detail:'No Bookmark matches the given query.'});
    res.writeHead(404,{'Content-Type':'text/plain;charset=UTF-8'});
    res.end(path.startsWith('lists/')?'List not found':'Bookmark not found');
    return;
  }
  if(path.endsWith('/lists'))return reply(200,{lists:[...privateLists.filter(item=>listMembers.has(item.id+'/'+id)),...(membership.has(id)?[list]:[])]});
  if(service==='linkding'&&req.method==='POST'&&/\/(un)?archive\/$/.test(path)){
    row.is_archived=path.endsWith('/archive/');row.date_modified=serverNow();
    return reply(204);
  }
  if(path.endsWith('/tags')){
    if(tagsDown.karakeep&&req.method==='POST'){res.writeHead(500,{'Content-Type':'text/plain;charset=UTF-8'});res.end('Internal Server Error');return;}
    row.modifiedAt=karakeepNow();
    if(req.method==='POST'){for(const tag of data.tags)row.tags.push({id:'tag'+row.tags.length,name:tag.tagName,attachedBy:'human'});return reply(200,{attached:row.tags.map(t=>t.id)});}
    row.tags=row.tags.filter(t=>!data.tags.some(x=>x.tagId===t.id));return reply(200,{detached:data.tags.map(t=>t.tagId)});
  }
  if(req.method==='DELETE'){store.delete(id);return reply(204);}
  if(req.method==='PATCH'&&service==='linkding'&&holdLinkdingPatch) await holdLinkdingPatch;
  if(req.method==='PATCH'&&service==='linkding'){
    if(down.linkding||tooLongForPostgres(data.tag_names))return serverError();
    // serializers.py update(): only the writable fields that were sent change
    // (tags are kept when omitted); update_bookmark() stamps date_modified.
    for(const key of ['url','title','description','notes','is_archived','unread','shared','tag_names'])if(data[key]!==undefined)row[key]=data[key];
    row.date_modified=serverNow();
    return reply(200,serialize(row));
  }
  if(req.method==='PATCH'){Object.assign(row,data);row.modifiedAt=karakeepNow();}
  return reply(200,service==='linkding'?serialize(row):row);
});
const profile=mkdtempSync(join(tmpdir(),'pbp-bookmark-runtime-'));
const cleanupProfile = guardProfile(profile);
let ctx;
try{
  await new Promise((r, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); r(); });
  });
  origin='http://127.0.0.1:'+server.address().port;
  // The same pages under a name the extension is never granted, so it cannot read them.
  unreadOrigin='http://localhost:'+server.address().port;
  // URL cleaning leaves IP hosts and the bare `localhost` alone as OAuth-like
  // (shared.js _isOAuthCallback), and plain HTTP is only ever granted for those
  // loopback names (manifest optional_host_permissions). A page meant to be
  // cleaned is therefore an https one: the browser never reaches the network (see
  // the route in the cleaning case), the grant is the manifest's https wildcard.
  const cleanOrigin='https://cleaning.test';
  const launch=()=>chromium.launchPersistentContext(profile,{headless:true,executablePath:chromium.executablePath(),viewport:{width:1280,height:900},args:[`--disable-extensions-except=${root}`,`--load-extension=${root}`,'--no-first-run','--disable-background-networking','--disable-component-update','--disable-sync','--no-pings','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost']});
  const getWorker=async ctx=>ctx.serviceWorkers().find(w=>w.url().startsWith('chrome-extension://'))||ctx.waitForEvent('serviceworker');
  const errors=[];
  // "Saved" stays on the button for 1.2 s. Polling every 100 ms can miss it on a
  // busy runner, so watch the class from before the click and wait for the flag.
  const watchSaved=popup=>popup.evaluate(()=>{const b=document.getElementById('submit-btn');window.__pbpSavedSeen=false;window.__pbpSavedObs?.disconnect();window.__pbpSavedObs=new MutationObserver(()=>{if(b.classList.contains('saved-success'))window.__pbpSavedSeen=true;});window.__pbpSavedObs.observe(b,{attributes:true,attributeFilter:['class']});});
  const sawSaved=popup=>popup.evaluate(()=>window.__pbpSavedSeen===true||document.getElementById('submit-btn').classList.contains('saved-success'));
  async function until(read, label) {
    const deadline=performance.now()+15000;
    while(performance.now()<deadline){if(await read())return;await new Promise(r=>setTimeout(r,100));}
    throw new Error('Timed out: '+(typeof label==='function'?label():label)+'; page errors: '+errors.join('; '));
  }
  ctx=await launch();let worker=await getWorker(ctx);const extId=new URL(worker.url()).hostname;
  await worker.evaluate(async()=>{await primeSettings();await chrome.storage.local.set({optSyncEnabled:false,optAiAutoTags:false,previewAiEnabled:false,optAutoCloseAfterSave:false,optLang:'en',optCheckBookmarkStatus:false});});
  await ctx.close();ctx=null;
  // Same isolated-profile grant technique as qa-drive; no user profile changes.
  const prefsPath=join(profile,'Default','Preferences'),prefs=JSON.parse(readFileSync(prefsPath,'utf8'));
  for(const key of ['granted_permissions','active_permissions']){
    const bucket=prefs.extensions.settings[extId][key] ||= {};
    const hosts=bucket.explicit_host ||= [];for(const granted of [origin,cleanOrigin])if(!hosts.includes(granted+'/*'))hosts.push(granted+'/*');
  }
  writeFileSync(prefsPath,JSON.stringify(prefs));ctx=await launch();worker=await getWorker(ctx);await worker.evaluate(()=>primeSettings());
  ctx.on('page',page=>page.on('pageerror',error=>errors.push(error.message)));
  await ctx.route(/^https:\/\//,route=>route.abort());
  assert(await worker.evaluate(origin=>chrome.permissions.contains({origins:[origin+'/*']}),origin));
  const article=await ctx.newPage();await article.goto(origin+'/article');
  const pageUrl='chrome-extension://'+extId+'/';
  const linkdingCreates=since=>requests.slice(since).filter(r=>r.service==='linkding'&&r.method==='POST'&&r.path==='bookmarks/');
  const draftFor=pageUrl=>worker.evaluate(async url=>Object.values(await chrome.storage.session.get(null)).find(row=>row?.pageUrl===url)?.draft||null,pageUrl);
  const openOnTab=async()=>{await article.bringToFront();const opened=ctx.waitForEvent('page');await worker.evaluate(url=>chrome.tabs.create({url,active:false}),pageUrl+'popup.html');const popup=await opened;
    await popup.waitForFunction(()=>typeof _popupDraftContext!=='undefined'&&_popupDraftContext?.ready===true&&!document.getElementById('submit-btn').disabled);
    await popup.evaluate(()=>{settings.optAutoCloseAfterSave=false;});return popup;};
  const checkWebTab=async(action,target)=>{
    const [tab]=await Promise.all([ctx.waitForEvent('page',{timeout:8000}),action()]);
    try{
      await tab.waitForLoadState('domcontentloaded');
      assert.equal(tab.url(),target);
      assert.equal(await tab.locator('body').textContent(),'Bookmark web UI');
    }finally{await tab.close();}
  };
  const settled=(popup,status)=>popup.waitForFunction(status=>bookmarkLookup.status===status,status);
  // Between blocks of a filtered run: everything a block may leave behind in
  // the worker, the server fixture and the browser, so a block never depends on
  // the one before it. Every block runs it, in a full run too, so a full run is exactly the blocks' lone runs in order.
  // Forget every cached bookmark lookup: the worker's memory and the
  // storage.session copy that outlives a stopped worker (linkding entries).
  const forgetLookups=()=>worker.evaluate(async()=>{statusCache.clear();await _statusMirrorTail;await chrome.storage.session.remove('_linkdingStatus');});
  const resetForBlock=async()=>{
    await forgetLookups();
    await worker.evaluate(async()=>{
      const rows=await chrome.storage.session.get(null);
      const drafts=Object.entries(rows).filter(([,row])=>row?.pageUrl).map(([key])=>key);
      if(drafts.length)await chrome.storage.session.remove(drafts);
      await chrome.storage.local.set({offlineQueue:[],optCheckBookmarkStatus:false,linkdingPreload:false,linkdingBrowserMetadata:true,linkdingSingleFile:false});await chrome.storage.local.remove(['urlClean','linkdingSingleFileOwner']);
    });
    for(const page of ctx.pages())if(page!==article)await page.close();
    // The extension origin's localStorage mirror of optSyncEnabled is only kept
    // current by open pages; bring it back in line with storage so a block that
    // turned sync on cannot make the next page read settings from the wrong area.
    const mirrorPage=await ctx.newPage();
    try{
      await mirrorPage.goto(pageUrl+'options.html');
      await mirrorPage.evaluate(async()=>{const r=await chrome.storage.local.get('optSyncEnabled');localStorage.setItem('pp-sync-enabled',r.optSyncEnabled===true?'1':'0');});
    }finally{await mirrorPage.close();}
    records.linkding.clear();records.karakeep.clear();membership.clear();raceCreates.clear();
    postgres.linkding=false;down.linkding=false;checkDown.linkding=false;tagsDown.karakeep=false;gate.linkding=false;holdLinkdingPatch=null;holdLinkdingCheck=null;holdLinkdingCreate=null;
    await article.goto(origin+'/article');
  };
  // Open options.html only after options.js DOMContentLoaded and the initial
  // connection overview have settled, so radio/credential init and click
  // listener bindings cannot race early .check() / .fill() / .click() steps.
  const gotoOptions=async(page,hash='')=>{
    await page.goto(pageUrl+'options.html'+hash);
    await page.waitForFunction(()=>document.documentElement.dataset.optionsReady==='1'&&!!document.querySelector('#connection-health .connection-health-row'));
    return page;
  };
  const openOptions=async(hash='')=>gotoOptions(await ctx.newPage(),hash);
  // The connection a block needs, made through the settings page like a user.
  const ensureConnected=async service=>{
    const current=await worker.evaluate(()=>pbpReadBookmarkConnection());
    if(current.service===service&&current.account)return;
    const options=await openOptions();
    await options.locator(`input[name="bookmark-service"][value="${service}"]`).check();
    await options.locator('#opt-'+service+'-url').fill(origin+'/'+service+'/');
    await options.locator('#opt-'+service+'-token').fill('fixture-key');
    await options.locator('#connect-'+service).click();
    await options.locator('#connect-'+service+'-status').filter({hasText:'Connected'}).waitFor({timeout:10000});
    await until(()=>options.evaluate(async service=>{const c=await pbpReadBookmarkConnection();return c.service===service&&!!c.account;},service),service+' connection persisted');
    await options.close();
  };
  let blockIndex=0;
  async function block(name,needs,run){
    assert.equal(BLOCKS[blockIndex++],name,'runtime blocks drifted from the BLOCKS list');
    if(!selected(name))return;
    await resetForBlock();for(const service of needs)await ensureConnected(service);
    await run();
  }
  await block('archive explanation and JSON restore',[],async()=>{
  const backupPage=await openOptions();
  // No service is connected. Looking at another form must leave settings
  // for the device's active service (Pinboard) in place.
  const archiveHint=backupPage.locator('#wayback-selfhosted-private-hint');
  assert.equal(await archiveHint.count(),1,'self-hosted archive explanation is missing');
  for(const service of ['pinboard','karakeep','linkding','pinboard']){
    await backupPage.locator('#tab-general').click();
    await backupPage.locator(`input[name="bookmark-service"][value="${service}"]`).check();
    await backupPage.locator('#tab-archive').click();
    assert.equal(await archiveHint.isVisible(),false,service+' form changed the active archive explanation');
    if(service==='linkding'){
      assert(await backupPage.locator('#opt-linkding-singlefile').isDisabled(),'unconnected SingleFile can be enabled');
      assert.equal(await backupPage.locator('#opt-linkding-singlefile-label').getAttribute('data-i18n'),'optLinkdingSingleFileConnect');
    }
    assert(await backupPage.locator('#tab-tags').isVisible(),service+' form hid Pinboard tags');
  }
  console.log('archive explanation and Tags stay on the active service while viewing other forms');
  const restored=await backupPage.evaluate(async()=>{
    const before=(await indexedDB.databases()).map(db=>db.name).filter(name=>['pbp-vocab','pbp-dict-archive','pbp-ask-archive'].includes(name)).sort();
    const empty=await pbpBackupPersonalLibraryEmpty();
    const after=(await indexedDB.databases()).map(db=>db.name).filter(name=>['pbp-vocab','pbp-dict-archive','pbp-ask-archive'].includes(name)).sort();
    const payload={_schemaVersion:3,_backup:{createdAt:'2026-10-01T00:00:00.000Z',extensionVersion:'2.0.0',source:'manual'},_highlightsOwner:'restored-personal',_highlights:{pbp_hl_restore_fixture:{v:1,url:'https://fixture.test/restore',title:'Restore',items:[{id:'fixture-hl',n:1,quote:'restored quote',color:1,ts:1}]}}};
    const result=await pbpApplyBackupPayload(payload,{exportableKeys:[],sections:{settings:false,themes:false,secrets:false,highlights:true,vocabulary:false}});
    const owner=await pbpPersonalLibraryAccount();
    const populated=await pbpBackupPersonalLibraryEmpty();
    const denied=await pbpBackupLibraryIdentity({highlightsOwner:'another-library'},{highlights:true},{apply:true});
    return {before,after,empty,populated,result,owner,denied};
  });
  assert(restored.empty);assert.deepEqual(restored.before,restored.after,'emptiness probe created a database');
  assert.equal(restored.result.highlights,'applied');assert(restored.result.libraryAdopted);
  assert.equal(restored.owner,'restored-personal');assert.equal(restored.populated,false);assert.equal(restored.denied,'');
  await backupPage.close();
  console.log('empty-library JSON restore adopted its owner; a populated library refused another owner');
  });
  let personalOwner;
  await block('services: connect, save, reader',[],async()=>{
  for(const service of ['linkding','karakeep']){
    const options=await openOptions();
    await options.locator(`input[name="bookmark-service"][value="${service}"]`).check();
    const en=JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8'));
    // The gateway ? stays reachable with the gateway on None and answers "when do I need one": only that paragraph is visible.
    await options.locator('#'+service+'-gateway-help > summary').click();
    await options.locator('#'+service+'-gateway-none-help').waitFor({state:'visible',timeout:5000}).catch(()=>{throw new Error('gateway help does not say when a gateway is needed while the gateway is None')});
    assert((await options.locator('#'+service+'-gateway-none-help').textContent()).trim()===en.bookmarkGatewayNoneHint.message,'none help text is not the new copy');
    assert(await options.locator('#'+service+'-gateway-cf-help').isHidden(),'Cloudflare steps show while the gateway is None');
    assert(await options.locator('#'+service+'-gateway-custom-help').isHidden(),'custom help shows while the gateway is None');
    await options.evaluate(service=>{const s=document.getElementById('opt-'+service+'-gateway');s.value='cloudflare';s.dispatchEvent(new Event('change',{bubbles:true}));},service);
    assert(await options.locator('#'+service+'-gateway-cf-help').isVisible()&&await options.locator('#'+service+'-gateway-none-help').isHidden(),'Cloudflare help does not replace the none help');
    await options.evaluate(service=>{const s=document.getElementById('opt-'+service+'-gateway');s.value='none';s.dispatchEvent(new Event('change',{bubbles:true}));},service);
    // The connection overview follows the chosen service (its first row names it).
    await until(()=>options.evaluate(name=>(document.querySelector('#connection-health .connection-health-name')?.textContent||'').includes(name),service==='karakeep'?'Karakeep':'linkding'),'connection overview names '+service);
    // Header names/labels re-apply on a language re-apply: a stale name is rewritten, not left behind.
    await options.evaluate(()=>{for(const el of document.querySelectorAll('[data-gw-header],[data-gw-header-name],[data-gw-header-value]'))el.matches('label')?el.textContent='stale':el.setAttribute('aria-label','stale');document.dispatchEvent(new Event('pbp:i18n-applied'));});
    assert.equal(await options.evaluate(()=>[document.querySelector('label[data-gw-header="2"]').textContent,document.querySelector('[data-gw-header-name="2"]').getAttribute('aria-label'),document.querySelector('[data-gw-header-value="2"]').getAttribute('aria-label')].join('|')),
      ['Header 2','Header 2 name','Header 2 value'].join('|'),'gateway header names stayed stale after pbp:i18n-applied');
    await options.locator('#opt-'+service+'-url').fill(origin+'/'+service+'/');
    {
      // Both servers' own token rejection (linkding JSON, Karakeep plain text)
      // is a token problem on the settings page, never a gateway.
      await options.locator('#opt-'+service+'-token').fill('wrong-key');
      await options.locator('#connect-'+service).click();
      const authMessage=JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8')).bookmarkConnectErrAuth.message;
      await options.locator('#connect-'+service+'-status').filter({hasText:authMessage}).waitFor({timeout:10000}).catch(async error=>{console.error({status:await options.locator('#connect-'+service+'-status').textContent()});throw error;});
      assert.equal((await options.locator('#connect-'+service+'-status').textContent()).trim(),authMessage);
      // A rejected connect is an error state, not the default success colour, and it marks the token field.
      assert(await options.locator('#connect-'+service+'-status.bad').count(),'auth rejection status has no .bad state class');
      assert.equal(await options.locator('#opt-'+service+'-token').getAttribute('aria-invalid'),'true');
      // Plain http on a public host is a URL problem: its own message, and the URL field is marked.
      await options.locator('#opt-'+service+'-url').fill('http://bookmarks.example.com/');
      await options.locator('#connect-'+service).click();
      assert.equal((await options.locator('#connect-'+service+'-status').textContent()).trim(),JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8')).bookmarkUrlInvalid.message);
      assert.equal(await options.locator('#opt-'+service+'-url').getAttribute('aria-invalid'),'true');
      await options.locator('#opt-'+service+'-url').fill(origin+'/'+service+'/');
      // The earlier service's connection may still be saved; this one must not be.
      assert(!(await options.evaluate(async service=>{const c=await pbpReadBookmarkConnection();return c.service===service&&c.account;},service)),'wrong-key connection was saved');
    }
    await options.locator('#opt-'+service+'-token').fill('fixture-key');
    console.log(service+' permission:',await options.evaluate(origin=>chrome.permissions.contains({origins:[origin+'/*']}),origin));
    await options.locator('#connect-'+service).click();
    await options.locator('#connect-'+service+'-status').filter({hasText:'Connected'}).waitFor({timeout:10000}).catch(async error=>{console.error({status:await options.locator('#connect-'+service+'-status').textContent(),requests:requests.map(r=>({path:r.path,method:r.method})),errors});throw error;});
    await until(()=>options.evaluate(async service=>{const c=await pbpReadBookmarkConnection();return c.service===service&&!!c.account;},service),'selected service persisted');
    await options.setViewportSize({width:400,height:900});
    assert(await options.evaluate(service=>document.getElementById('opt-'+service+'-url').getBoundingClientRect().width>=document.getElementById('opt-'+service+'-token').parentElement.getBoundingClientRect().width-1,service),'server URL field does not fill its form column');
    await options.locator('#panel-general .settings-section').first().screenshot({path:join(evidenceDir,'pbp-'+service+'-settings.png')});
    assert(await options.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),'settings horizontal overflow');
    const owner=await worker.evaluate(()=>pbpVocabCurrentOwner());
    if(!personalOwner){personalOwner=owner;assert(await worker.evaluate(owner=>pbpVocabSaveWord(owner,{term:'shared',language:'en',gloss:'fixture',contexts:[]}),owner));}
    assert.equal(owner,personalOwner);
    assert.equal(await worker.evaluate(async owner=>(await pbpVocabAll(owner)).length,owner),1);
    assert.equal((await worker.evaluate(()=>pbpReadBookmarkConnection())).service,service);
    if(service==='linkding') assert.equal(await options.evaluate(async()=>JSON.parse(deobfuscateKey((await pbpReadSettingsWithSecrets(SETTINGS_DEFAULTS)).linkdingToken)).sharing),true,'Connect did not persist the non-secret sharing capability');
    await options.close();await article.bringToFront();
    const popupPromise=ctx.waitForEvent('page');
    await worker.evaluate(url=>chrome.tabs.create({url,active:false}),pageUrl+'popup.html');
    let popup=await popupPromise;await popup.waitForLoadState();
    await popup.locator('#main-section:not(.hidden)').waitFor({timeout:10000}).catch(async error=>{console.error({errors,popupUrl:popup.url(),body:(await popup.locator('body').innerText()).slice(0,1200),connection:await popup.evaluate(async()=>{const c=await pbpReadBookmarkConnection();return {service:c.service,connected:!!c.account};})});throw error;});
    await popup.waitForFunction(()=>typeof _popupDraftContext!=='undefined'&&_popupDraftContext?.ready===true&&!document.getElementById('submit-btn').disabled);
    assert(await popup.locator('#save-tabset-btn').isHidden(),service+' shows Pinboard Tab Sets');
    const links=await popup.locator('.quick-links a').evaluateAll(nodes=>nodes.map(a=>a.href));
    const views=service==='linkding'?['bookmarks','bookmarks?unread=yes','bookmarks/archived','bookmarks/shared']
      :['dashboard/bookmarks','dashboard/favourites','dashboard/archive','dashboard/lists'];
    assert.deepEqual(links,views.map(path=>origin+'/'+service+'/'+path));
    assert.equal(await popup.locator('#unread-link').isVisible(),service==='linkding','no Karakeep list is bound yet');
    if(service==='linkding'){
      assert(await popup.locator('#private-check').isHidden());assert(await popup.locator('#share-check').isVisible());assert(!await popup.locator('#share-check').isChecked());
      await popup.keyboard.press('Alt+p');assert(await popup.locator('#private-check').isChecked(),'Alt+P toggled hidden supported Private');assert(!await popup.locator('#share-check').isChecked(),'Alt+P changed visible Share');
      await popup.locator('#share-check').check();
      await until(()=>worker.evaluate(async()=>Object.values(await chrome.storage.session.get(null)).some(row=>row?.draft?.private===false&&row.draft.sharedExplicit===true)),'shared choice persisted in private draft field');
      await popup.close();await article.bringToFront();
      const reopened=ctx.waitForEvent('page');await worker.evaluate(url=>chrome.tabs.create({url,active:false}),pageUrl+'popup.html');popup=await reopened;
      await popup.waitForFunction(()=>typeof _popupDraftContext!=='undefined'&&_popupDraftContext?.ready===true&&!document.getElementById('submit-btn').disabled);
      assert(await popup.locator('#share-check').isChecked(),'reopening lost the shared draft choice');
      await popup.locator('#share-check').uncheck();
    }
    await popup.locator('#title-input').fill(service+' title');await popup.locator('#description-input').fill('My note');
    const tagField=popup.locator('#tags-input');
    await tagField.fill('reading');
    if(service==='linkding')await tagField.press('Enter'); // Confirmed chip vs still typing on Karakeep.
    await watchSaved(popup);
    await tagField.press(service==='linkding'?'Control+Enter':'Meta+Enter');
    await until(()=>sawSaved(popup),'popup save success').catch(async error=>{console.error({requests:requests.map(r=>({path:r.path,method:r.method})),status:await popup.locator('body').innerText()});throw error;});
    assert.equal(records[service].size,1,service+' popup did not save');
    const saved=records[service].values().next().value;
    assert.deepEqual(service==='linkding'?saved.tag_names:saved.tags.map(tag=>tag.name),['reading']);
    await settled(popup,'found');
    const detailUrl=origin+(service==='linkding'?'/linkding/bookmarks?details=1':'/karakeep/dashboard/preview/b1');
    await checkWebTab(()=>popup.locator('#existing-info .action-link').click({timeout:5000}),detailUrl);
    if(service==='linkding'){
      const latestWrite=()=>requests.filter(r=>r.service==='linkding'&&['POST','PATCH'].includes(r.method)).at(-1);
      assert.equal(latestWrite().method,'POST');assert.equal(latestWrite().data.shared,false);
      // The popup read /article and knows it has no meta description: a known
      // empty Description, so linkding is asked not to scrape one in.
      assert.deepEqual([latestWrite().query,latestWrite().data.description],['?disable_scraping',''],'a read page without a meta description was left to linkding');
      const reopen=async()=>{await popup.close();await article.bringToFront();const event=ctx.waitForEvent('page');await worker.evaluate(url=>chrome.tabs.create({url,active:false}),pageUrl+'popup.html');popup=await event;await popup.waitForFunction(()=>document.getElementById('existing-banner')&&!document.getElementById('existing-banner').classList.contains('hidden')&&!document.getElementById('submit-btn').disabled);};
      await reopen();assert(!await popup.locator('#share-check').isChecked());
      await popup.evaluate(()=>{settings.optAutoCloseAfterSave=false;});
      await popup.locator('#share-check').check();await popup.locator('#submit-btn').click();await until(()=>latestWrite().data.shared===true,'popup changed sharing');
      await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
      assert((await popup.locator('#status-msg').textContent()).startsWith(en.bookmarkUpdated.message),'popup did not confirm its completed update');
      [...records.linkding.values()][0].shared=false;
      await popup.locator('#title-input').fill('Second same-popup title edit');await popup.locator('#submit-btn').click();
      await until(()=>latestWrite().data.title==='Second same-popup title edit','second same-popup update');
      assert(!Object.hasOwn(latestWrite().data,'shared')&&![...records.linkding.values()][0].shared,'settled sharing intent leaked into later title edit');
      await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
      assert((await popup.locator('#status-msg').textContent()).startsWith(en.bookmarkUpdated.message),'popup did not confirm its completed update');
      [...records.linkding.values()][0].shared=true;
      let releasePatch;
      holdLinkdingPatch=new Promise(resolve=>{releasePatch=resolve;});
      await popup.locator('#share-check').uncheck();
      const beforePending=requests.length;await popup.locator('#submit-btn').click();
      await until(()=>requests.length>beforePending&&latestWrite().data.shared===false,'held sharing PATCH');
      assert(await popup.locator('#share-check').isEnabled(),'sharing control unexpectedly disabled during delivery');
      await popup.locator('#share-check').check();await popup.locator('#share-check').uncheck();
      holdLinkdingPatch=null;releasePatch();
      await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
      assert((await popup.locator('#status-msg').textContent()).startsWith(en.bookmarkUpdated.message),'popup did not confirm its completed update');
      assert(await popup.evaluate(()=>_linkdingSharedExplicit),'delivery cleared a later same-value sharing choice');
      [...records.linkding.values()][0].shared=true;
      await popup.locator('#title-input').fill('Apply later explicit choice');await popup.locator('#submit-btn').click();
      await until(()=>latestWrite().data.title==='Apply later explicit choice','later explicit choice delivery');
      assert.equal(latestWrite().data.shared,false,'later explicit choice was not delivered');
      await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
      assert((await popup.locator('#status-msg').textContent()).startsWith(en.bookmarkUpdated.message),'popup did not confirm its completed update');
      assert(!await popup.evaluate(()=>_linkdingSharedExplicit),'latest settled choice was not consumed');
      [...records.linkding.values()][0].shared=true;

      await reopen();assert(await popup.locator('#share-check').isChecked(),'existing shared record was not filled');
      await popup.keyboard.press('Alt+p');assert(!await popup.locator('#private-check').isChecked()&&await popup.locator('#share-check').isChecked(),'Alt+P changed hidden Private on an existing shared record');
      [...records.linkding.values()][0].shared=false; // Another client unshares after this popup loaded.
      await popup.locator('#title-input').fill('Unrelated title edit');await popup.locator('#submit-btn').click();await until(()=>latestWrite().data.title==='Unrelated title edit','title-only update');assert(!Object.hasOwn(latestWrite().data,'shared'),'title update rewrote shared');
      assert.equal([...records.linkding.values()][0].shared,false,'untouched popup republished remote private bookmark');
      [...records.linkding.values()][0].shared=true;
      const merge=await worker.evaluate(url=>submitSaveIntent({mode:'merge',url,title:'Ignored',notes:'',tags:'extra',private:true,toread:false}),origin+'/article');assert.equal(merge.status,'saved');assert(!Object.hasOwn(latestWrite().data,'shared'),'merge rewrote shared');
    }
    await popup.close();
    const account=(await worker.evaluate(()=>getCurrentBookmarkAuth())).account;
    await worker.evaluate(async data=>chrome.storage.local.set({md_preview_data_services:{markdown:'# Runtime article\n\n'+'A synthetic article for the reader.\n\n'.repeat(55),title:'Runtime article',url:data.url,baseUrl:data.url,account:data.account,tags:[],description:'',source:'local',ts:Date.now()}}),{url:origin+'/article',account});
    const reader=await ctx.newPage();await reader.goto(pageUrl+'md-preview.html?k=services');
    await reader.waitForFunction(()=>document.getElementById('reader-bookmark-later')?.getAttribute('aria-busy')==='false');
    await checkWebTab(()=>reader.locator('#reader-bookmark-open').click({timeout:5000}),detailUrl);
    await checkWebTab(()=>reader.locator('#reader-bookmark-footer-open').click({timeout:5000}),detailUrl);
    for (const id of ['archive','open','footer-archive','footer-open']) {
      const button=reader.locator('#reader-bookmark-'+id);
      const box=await button.boundingBox();
      assert(box && Math.abs(box.width-20)<1 && Math.abs(box.height-20)<1,id+' does not fit the reader rail or footer');
      assert(await button.evaluate(el=>el.querySelector('svg') && !!el.title && el.getAttribute('aria-label')===el.title),id+' lacks a named icon');
    }
    for(const [button,desired] of [['archive',true],['footer-archive',false]]){
      // Native auto-popover dismissal precedes click. An action invoked by
      // pointer must leave both the editor and its uncommitted input in place.
      if(!desired)await reader.locator('#reader-bookmark-footer').evaluate(el=>el.scrollIntoView({block:'end',behavior:'instant'}));
      await reader.locator('#reader-bookmark-'+button.replace('archive','edit')).click();
      const editor=reader.locator('#reader-bookmark-editor:popover-open');
      await editor.waitFor();
      await reader.locator('#reader-bookmark-title').fill('Pending reader title');
      await reader.locator('#reader-bookmark-tags').fill('pending-tag');
      if(desired){
        await editor.screenshot({path:join(evidenceDir,'reader-'+service+'-edit.png')});
        await reader.mouse.click(800,90);
        assert(!await editor.isVisible(),'outside click should dismiss the editor');
        await reader.waitForFunction(message=>['status','footer-status'].every(name=>{
          const bar=document.getElementById('reader-bookmark-'+name);
          return bar&&!bar.hidden&&bar.textContent===message;
        }),en.readerBookmarkDraft.message);
        await reader.locator('#reader-bookmark-edit').click();
        await editor.waitFor();
        assert.equal(await reader.locator('#reader-bookmark-title').inputValue(),'Pending reader title','lost draft after dismissal');
        await reader.keyboard.press('Escape');
        await editor.waitFor({state:'hidden'});
        await reader.locator('#reader-bookmark-save').click();
        await editor.waitFor();
        assert.equal(await reader.locator('#reader-bookmark-tags').inputValue(),'pending-tag');
      }
      const before=requests.length;
      const archive=reader.locator('#reader-bookmark-'+button+'[aria-busy="false"]');
      await archive.click();
      assert(await editor.isVisible(),button+' dismissed a dirty editor');
      for(const action of ['edit','later','save']){
        const other=reader.locator('#reader-bookmark-'+button.replace('archive',action));
        if(await other.isVisible() && await other.isEnabled())await other.click();
        assert(await editor.isVisible(),action+' dismissed a dirty editor');
      }
      assert.equal(await reader.locator('#reader-bookmark-title').inputValue(),'Pending reader title');
      assert.equal(await reader.locator('#reader-bookmark-tags').inputValue(),'pending-tag');
      await reader.locator('#reader-bookmark-cancel').click();
      assert(!requests.slice(before).some(r=>r.method!=='GET'));
      await archive.click();
      await reader.waitForFunction(desired=>['archive','footer-archive'].every(id=>{
        const btn=document.getElementById('reader-bookmark-'+id);
        return btn.getAttribute('aria-busy')==='false'&&btn.getAttribute('aria-pressed')===String(desired);
      }),desired);
      const row=[...records[service].values()][0];
      assert.equal(service==='linkding'?row.is_archived:row.archived,desired);
      assert.equal(service==='linkding'?row.unread:membership.size>0,false);
    }
    await reader.locator('#reader-bookmark-later').click();
    await reader.waitForFunction(()=>document.getElementById('reader-bookmark-later')?.getAttribute('aria-pressed')==='true');
    assert(service==='linkding'?[...records.linkding.values()][0].unread:membership.size===1);
    await reader.locator('#reader-bookmark-edit[aria-busy="false"]').click();
    await reader.locator('#reader-bookmark-editor:popover-open').waitFor();
    if(service==='karakeep')assert(await reader.locator('#reader-bookmark-private').isHidden());
    else {assert(await reader.locator('#reader-bookmark-private').isVisible());assert(await reader.locator('#reader-bookmark-private').isChecked());assert((await reader.locator('#reader-bookmark-private').locator('xpath=ancestor::label').textContent()).includes('Share'));assert(!Object.hasOwn(requests.filter(r=>r.service==='linkding'&&r.method==='PATCH').at(-1).data,'shared'),'reader Read Later changed sharing');}
    if(service==='linkding'){
      const latestPatch=()=>requests.filter(r=>r.service==='linkding'&&r.method==='PATCH').at(-1);
      const row=[...records.linkding.values()][0];row.shared=false;
      await reader.locator('#reader-bookmark-title').fill('Reader title-only edit');
      await reader.locator('#reader-bookmark-apply').click();
      await until(()=>latestPatch().data.title==='Reader title-only edit','reader title-only delivery');
      assert(!Object.hasOwn(latestPatch().data,'shared')&&!row.shared,'untouched reader republished remotely private bookmark');
      for(const desired of [true,false]){
        await reader.locator('#reader-bookmark-editor:popover-open').waitFor({state:'hidden'});
        // Closing the editor precedes the post-save refresh. Wait for the
        // operation to settle, otherwise edit() correctly ignores this click.
        await reader.locator('#reader-bookmark-edit[aria-busy="false"]').click();await reader.locator('#reader-bookmark-editor:popover-open').waitFor();
        await reader.locator('#reader-bookmark-private').setChecked(desired);
        const before=requests.length;await reader.locator('#reader-bookmark-apply').click();
        await until(()=>requests.length>before&&latestPatch().data.shared===desired,'reader explicit sharing delivery');
        assert.equal(row.shared,desired);
      }
      await reader.locator('#reader-bookmark-editor:popover-open').waitFor({state:'hidden'});
      await reader.locator('#reader-bookmark-edit[aria-busy="false"]').click();await reader.locator('#reader-bookmark-editor:popover-open').waitFor();
    }
    await reader.locator('#reader-bookmark-delete').click();await reader.locator('.confirm-yes').click();
    await reader.waitForFunction(()=>document.getElementById('reader-bookmark-status')?.textContent==='Bookmark deleted');
    for(const action of ['open','footer-open'])assert(await reader.locator('#reader-bookmark-'+action).isHidden(),'reader kept a deleted bookmark link');
    assert.equal(records[service].size,0);await reader.close();
    assert.equal(await worker.evaluate(()=>pbpVocabCurrentOwner()),personalOwner);
    if(service==='karakeep'){
      // The real worker records a delivered summary block where the popup reads it back (ai-cache.js in the service worker).
      const owned=await worker.evaluate(async url=>{
        const notes='Auto notes\n\nA plain summary paragraph.',range={start:'Auto notes\n\n'.length,end:notes.length};
        const result=await submitSaveIntent({mode:'merge',url,title:'T',notes,tags:'',private:true,toread:false},{summaryRange:range});
        return {status:result.status,range,owned:await pbpAiLoadSummaryOwnership((await getCurrentBookmarkAuth()).account,url,notes)};
      },origin+'/article-summary');
      assert.equal(owned.status,'saved');assert.deepEqual(owned.owned,owned.range,'the worker did not record the delivered summary block');
      records.karakeep.clear();
    }
    console.log(service+': settings, popup save, reader Read Later/delete, shared vocabulary passed');
  }
  });
  await block('native lists, favorites, summaries, archives and inline search',[],async()=>{
    const en=JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8'));
    const flags={optShowSearch:true,optShowRecent:true,optLang:'en'};
    const prior=await worker.evaluate(keys=>chrome.storage.local.get(keys),Object.keys(flags));
    await worker.evaluate(values=>chrome.storage.local.set(values),flags);
    const safeList=(id,name,overrides={})=>({id,name,description:null,icon:'A',parentId:null,type:'manual',query:null,public:false,hasCollaborators:false,userRole:'owner',...overrides});
    privateLists.push(safeList('a','Study'),safeList('b','Research'),safeList('other','Elsewhere'),
      safeList('public','Public',{public:true}),safeList('smart','Smart',{type:'smart'}),safeList('shared','Shared',{hasCollaborators:true}));
    try{
      for(const service of ['karakeep','linkding']){
        await ensureConnected(service);
        const kk=service==='karakeep';
        const address=origin+'/article-native-'+service;
        await article.goto(address);
        const marker=requests.length;
        let popup=await openOnTab();await settled(popup,'missing');
        const save=async()=>{
          await watchSaved(popup);
          await popup.locator('#submit-btn').click();
          await until(()=>sawSaved(popup),'native save '+service);
          await settled(popup,'found');
        };
        assert(await popup.locator('#bookmark-archive').isHidden(),'cannot archive a missing record');
        assert.equal(await popup.locator('#bookmark-star').isVisible(),kk);
        assert.equal(await popup.locator('#bookmark-bundles').isVisible(),!kk);
        assert(!requests.slice(marker).some(r=>['lists','bundles/','bookmarks/search'].includes(r.path)),'popup prefetched optional data');
        await popup.locator('#title-input').fill('Bookmarks & more');
        if(kk){
          await popup.locator('#bookmark-star').check();
          await popup.locator('#bookmark-lists').click();
          const lists=popup.locator('#manual-lists input');
          await lists.first().waitFor();
          assert.equal(await lists.count(),3);
          await lists.nth(0).check();await lists.nth(1).check();
          // The create and first membership land. Only the second membership
          // should still need a write after the popup reloads that same ID.
          unavailableList='b';
          try{
            await popup.locator('#submit-btn').click();
            await popup.getByText(en.bookmarkPartialLists.message,{exact:true}).waitFor();
          }finally{unavailableList=null;}
          const row=[...records.karakeep.values()].find(r=>r.content.url===address);
          assert(row&&row.favourited);
          assert.deepEqual([...listMembers],['a/'+row.id]);
          assert.deepEqual(await popup.evaluate(()=>pbpNativeBookmarks.changes()),
            {bookmarkId:row.id,lists:[{id:'b',add:true}]});
          assert.deepEqual(await worker.evaluate(async()=>(await chrome.storage.local.get('offlineQueue')).offlineQueue||[]),[]);
        }
        await save();
        const stored=[...records[service].values()].find(r=>(kk?r.content.url:r.url)===address);
        assert(stored);
        if(kk){
          assert.equal(stored.favourited,true);
          assert.equal(requests.slice(marker).filter(r=>r.path==='bookmarks'&&r.method==='POST').length,1);
          assert.equal(requests.slice(marker).filter(r=>r.path==='lists/a/bookmarks/'+stored.id&&r.method==='PUT').length,1);
          assert.deepEqual([...listMembers].sort(),['a/'+stored.id,'b/'+stored.id]);
          stored.summary='<b>Summary</b>\nLine two';
          await popup.close();await forgetLookups();
          popup=await openOnTab();await settled(popup,'found');
          assert(await popup.locator('#bookmark-star').isChecked());
          await popup.locator('#bookmark-summary').click();
          assert.equal(await popup.locator('#service-summary').textContent(),stored.summary);
          assert.equal(await popup.locator('#service-summary b').count(),0);
          await popup.locator('#bookmark-lists').click();
          let lists=popup.locator('#manual-lists input');
          await lists.first().waitFor();
          assert.deepEqual(await lists.evaluateAll(items=>items.map(el=>el.checked)),[true,true,false]);
          listMembers.add('other/'+stored.id); // A concurrent addition after load.
          await lists.first().uncheck();await popup.locator('#bookmark-star').uncheck();
          const choices={bookmarkId:stored.id,favourited:false,lists:[{id:'a',add:false}]};
          await until(()=>worker.evaluate(async address=>Object.values(await chrome.storage.session.get(null))
            .some(row=>row?.pageUrl===address && row.draft?.organize?.favourited===false),address),'organization draft');
          await popup.close();
          popup=await openOnTab();await settled(popup,'found');
          await popup.waitForFunction(()=>!pbpNativeBookmarks.busy());
          lists=popup.locator('#manual-lists input');
          assert.deepEqual(await popup.evaluate(()=>pbpNativeBookmarks.changes()),choices);
          assert.deepEqual(await lists.evaluateAll(items=>items.map(el=>el.checked)),[false,true,true]);
          const from=requests.length;
          stored.note='Remote edit';
          const generation=await popup.evaluate(()=>bookmarkLookup.generation);
          let releaseLists;
          listsWait=new Promise(resolve=>{releaseLists=resolve;});
          try{
            await popup.locator('#submit-btn').click();
            await until(()=>requests.slice(from).some(r=>r.path==='lists'&&r.method==='GET'),'reviewing list memberships');
            // An unrelated keystroke during the review writes a full draft.
            // Closing before memberships return must not lose the selections.
            await popup.locator('#title-input').fill('Edited during reload');
            const draft=()=>worker.evaluate(async url=>Object.values(await chrome.storage.session.get(null))
              .find(r=>r?.pageUrl===url)?.draft,address);
            await until(async()=>(await draft())?.title==='Edited during reload','draft during review');
            assert.deepEqual((await draft()).organize,choices);
          }finally{releaseLists();listsWait=null;}
          await popup.waitForFunction(gen=>bookmarkLookup.generation>gen && bookmarkLookup.status==='found' &&
            !document.getElementById('submit-btn').classList.contains('loading'),generation);
          assert.equal((await popup.locator('#description-input').inputValue()),'Remote edit');
          assert.equal(await popup.locator('#bookmark-star').isChecked(),false);
          assert.deepEqual(await lists.evaluateAll(items=>items.map(el=>el.checked)),[false,true,true]);
          assert(!requests.slice(from).some(r=>r.method!=='GET'));
          await popup.close();
          popup=await openOnTab();await settled(popup,'found');
          await popup.waitForFunction(()=>!pbpNativeBookmarks.busy());
          assert.deepEqual(await popup.evaluate(()=>pbpNativeBookmarks.changes()),choices);
          assert.equal(await popup.locator('#title-input').inputValue(),'Edited during reload');
          await popup.locator('#title-input').fill('Bookmarks & more');
          await save();
          assert.equal(stored.favourited,false);
          assert.equal(stored.summary,'<b>Summary</b>\nLine two');
          assert.deepEqual([...listMembers].sort(),['b/'+stored.id,'other/'+stored.id]);
          assert.deepEqual(requests.slice(from).filter(r=>r.method!=='GET').map(r=>[r.path,r.method]),
            [['bookmarks/'+stored.id,'PATCH'],['lists/a/bookmarks/'+stored.id,'DELETE']]);
        }
        const archive=popup.locator('#bookmark-archive');
        if(kk){
          // A second update must use the state the preceding update wrote.
          await popup.locator('#description-input').fill('Another update');
          await save();
          assert.equal(stored.note,'Another update');
        }else{
          const before=requests.length;
          await popup.locator('#description-input').fill('Pending note');
          await archive.click();
          await popup.getByText(en.bookmarkSaveBeforeArchive.message,{exact:true}).waitFor();
          assert(!requests.slice(before).some(r=>r.method!=='GET'));
          assert.equal(await popup.locator('#description-input').inputValue(),'Pending note');
          await save();
          assert.equal(stored.notes,'Pending note');
          // A real description-only edit still advances date_modified.
          stored.description='Edited elsewhere';
          stored.date_modified=serverNow();
          const afterSave=requests.length;
          await popup.locator('#title-input').fill('Revised title');
          await popup.locator('#submit-btn').click();
          await popup.locator('#status-msg').filter({hasText:en.bookmarkChangedElsewhere.message}).waitFor();
          assert(!requests.slice(afterSave).some(r=>r.method!=='GET'));
          assert.equal(await popup.locator('#linkding-description-input').inputValue(),stored.description);
          await popup.locator('#title-input').fill('Bookmarks & more');
          await save();
        }
        // Seed a previously seen URL alias and an unrelated record. A
        // linkding alias can live only in the session mirror after SW sleep.
        const alias=address+(kk?'#intro':'/');
        await worker.evaluate(async({alias,id,kk})=>{
          const auth=await getCurrentBookmarkAuth();
          for(const [url,bookmarkId] of [[alias,id],[alias+'other',id+'0']]){
            pbpStatusCacheSet(url,auth,{bookmarked:true,timestamp:Date.now(),posts:[{bookmarkId,archived:false}]});
          }
          await _statusMirrorTail;
          if(!kk)statusCache.delete(alias);
        },{alias,id:String(stored.id),kk});
        const from=requests.length;
        const archived=()=>kk?stored.archived:stored.is_archived;
        for(const value of [true,false]){
          await archive.click();
          await until(()=>archived()===value,'native archive '+value);
          await popup.waitForFunction(text=>{
            const btn=document.getElementById('bookmark-archive');
            return !btn.disabled && btn.textContent===text && bookmarkLookup.status==='found';
          },value?en.bookmarkUnarchive.message:en.bookmarkArchive.message);
          await popup.waitForFunction(({address,value})=>[...document.querySelectorAll('#recent-bookmarks .recent-bm-item')]
            .some(item=>item.href===address)===!value,{address,value});
        }
        assert.deepEqual(await worker.evaluate(async alias=>{
          const auth=await getCurrentBookmarkAuth();
          await pbpStatusCacheRestore(alias,auth);
          return [alias,alias+'other'].map(url=>!!pbpStatusCacheGet(url,auth));
        },alias),[false,true],'archive must retire cached aliases of only this record');
        const writes=requests.slice(from).filter(r=>r.method!=='GET').map(r=>[r.method,r.path,r.data]);
        assert.deepEqual(writes,kk?[['PATCH','bookmarks/'+stored.id,{archived:true}],['PATCH','bookmarks/'+stored.id,{archived:false}]]
          :[['POST','bookmarks/'+stored.id+'/archive/',{}],['POST','bookmarks/'+stored.id+'/unarchive/',{}]]);
        const query=popup.locator('#search-input');
        await query.fill('Bookmarks & more');
        assert(!requests.slice(from).some(r=>r.path==='bookmarks/search'||r.query.includes('q=')),'typing sent search terms');
        if(kk)await popup.locator('#inline-search').click();
        else{
          await popup.locator('#bookmark-bundles').click();
          await popup.locator('#bundle-options button').click();
        }
        const result=popup.locator('#inline-results .recent-bm-item');
        await result.first().waitFor();
        assert.equal(await result.first().getAttribute('title'),'Bookmarks & more\n'+address);
        const pencil=popup.locator('#inline-results .recent-bm-edit').first();
        assert(await pencil.isVisible() && await pencil.getAttribute('aria-label')===en.recentEditTitle.message,'no accessible search result edit');
        const beforeOpen=requests.length;
        for(const [gesture,active] of [['middle',false],['Control+Enter',false],['Shift+Enter',true]]){
          const [opened]=await Promise.all([ctx.waitForEvent('page',{timeout:5000}),
            gesture==='middle'?result.first().click({button:'middle'}):result.first().press(gesture)]);
          try{
            await opened.waitForLoadState('domcontentloaded');
            assert.equal(opened.url(),address);
            assert.equal(await worker.evaluate(async url=>(await chrome.tabs.query({})).filter(t=>t.url===url)
              .sort((a,b)=>b.id-a.id)[0]?.active,address),active,gesture);
          }finally{await opened.close();}
        }
        assert(!requests.slice(beforeOpen).some(r=>r.method!=='GET'),'search result triggered a write');
        const lastSearch=()=>requests.filter(r=>r.service===service&&r.path===(kk?'bookmarks/search':'bookmarks/')&&r.method==='GET').at(-1);
        const params=new URLSearchParams(lastSearch().query);
        assert.equal(params.get('q'),'Bookmarks & more');assert.equal(params.get('bundle'),kk?null:'3');
        await popup.setViewportSize({width:420,height:780});
        await popup.screenshot({path:join(evidenceDir,'pbp-'+service+'-native.png'),fullPage:true});
        const overflow=await popup.evaluate(async()=>{
          const failures=[];
          for(const optLang of ['de','fr','ja','pl','ru','zh_CN','zh_HK','zh_TW','en']){
            await chrome.storage.local.set({optLang});await _refreshI18nAsync();
            if(_i18nMessagesLang!==optLang || document.documentElement.scrollWidth>innerWidth)failures.push(optLang);
            if(document.getElementById('search-status').textContent!==t('bookmarkSearchResults',String(document.querySelectorAll('#inline-results .recent-bm-item').length)))failures.push(optLang+'/results');
            for(const row of document.querySelectorAll('#native-actions, #search-actions')){
              const outer=row.getBoundingClientRect();
              for(const button of row.querySelectorAll('button:not([hidden]), label:not([hidden])')){
                const box=button.getBoundingClientRect();
                if(!button.textContent.trim() || !box.width || box.left<outer.left-1 || box.right>outer.right+1
                    || button.scrollWidth>button.clientWidth+1)failures.push(optLang+'/'+(button.id||'star'));
              }
            }
          }
          return failures;
        });
        assert.deepEqual(overflow,[],service+' native buttons must fit in all languages');
        assert.equal((await popup.locator('#submit-btn').textContent()).trim(),en.update.message);
        // The two shortcut hints must yield to Update/Delete. Long Platinum
        // labels can consume even the space normally left for Ctrl+Enter.
        const hintWidths=await popup.evaluate(async()=>{
          const html=document.documentElement;
          const theme=html.dataset.theme;
          const learn=html.classList.contains('pp-kbd-show');
          html.classList.add('pp-kbd-show');
          const failures=[];
          for(const [optLang,skin] of [['fr','platinum-light'],['fr','platinum-dark'],['en','']]){
            if(skin)html.dataset.theme=skin;else delete html.dataset.theme;
            await chrome.storage.local.set({optLang});await _refreshI18nAsync();
            await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
            const ctrl=document.getElementById('submit-hint');
            if(html.scrollWidth>innerWidth || (optLang==='en' && getComputedStyle(ctrl).visibility!=='visible')
                || [ctrl,document.getElementById('bottom-kb-hint')].some(el=>
                  getComputedStyle(el).visibility==='visible' && el.scrollWidth>el.clientWidth+1))failures.push(optLang+'/'+skin);
          }
          html.classList.toggle('pp-kbd-show',learn);
          if(theme)html.dataset.theme=theme;else delete html.dataset.theme;
          return failures;
        });
        assert.deepEqual(hintWidths,[],service+' clipped or missing shortcuts');
        // Check actual keyboard focus against each scrollport, including a
        // single result with no neighbours to give an outer ring any room.
        const clipped=[];
        async function checkRings(theme){
          await popup.keyboard.press('Tab');
          const failures=await popup.evaluate(()=>{
            const errors=[];
            for(const el of document.querySelectorAll('#inline-results button, #manual-lists input, #bundle-options button')){
              el.focus();
              const panel=el.closest('#inline-results, #manual-lists, #bundle-options');
              const style=getComputedStyle(el), box=el.getBoundingClientRect(), port=panel.getBoundingClientRect();
              const width=parseFloat(style.outlineWidth), outside=width+parseFloat(style.outlineOffset);
              if(el.matches('#inline-results .recent-bm-edit') && document.documentElement.dataset.theme?.startsWith('platinum-')
                  && ((style.boxShadow.match(/inset/g)||[]).length<2 || outside>-parseFloat(style.borderTopWidth)-1)){
                errors.push({panel:panel.id,focusedEdit:style.boxShadow,outside});
              }
              if(el.matches('#inline-results .recent-bm-item') &&
                  Math.min(parseFloat(style.paddingInlineStart),parseFloat(style.paddingInlineEnd))<=-parseFloat(style.outlineOffset)){
                errors.push({panel:panel.id,padding:style.paddingInline,offset:style.outlineOffset});
              }
              const gaps=[box.left-port.left, port.right-box.right, box.top-port.top, port.bottom-box.bottom];
              if(!el.matches(':focus-visible') || !width || Math.min(...gaps)<outside-0.5){
                errors.push({panel:panel.id,width,outside,gaps});
              }
            }
            return errors;
          });
          if(failures.length)clipped.push({theme,failures});
        }
        await checkRings('native');
        if(!kk){
          const choice=popup.locator('#bundle-options button[aria-pressed="true"]');
          assert.equal(await choice.evaluate(el=>getComputedStyle(el).textDecorationLine),'underline','flat selected bundle');
        }
        // Real custom controls in both modes, including a keyboard-focused
        // bundle, flat result rows and every dynamically mounted checkbox.
        for(const theme of ['platinum-light','platinum-dark']){
          await popup.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
          await checkRings(theme);
          await pencil.focus();
          await popup.locator('#inline-results').screenshot({path:join(evidenceDir,'search-'+service+'-'+theme+'.png')});
          await popup.locator(kk?'#bookmark-star':'#bundle-options button').first().focus();
          await popup.evaluate(()=>Promise.all(document.getAnimations().filter(a=>a.effect?.getTiming().iterations===1).map(a=>a.finished.catch(()=>{}))));
          const view=await popup.evaluate(()=>{
            const row=document.querySelector('#inline-results button');
            const focused=document.activeElement;
            const boxes=[...document.querySelectorAll('#native-bookmark input')].filter(el=>el.offsetWidth);
            return {flat:getComputedStyle(row).boxShadow==='none' && getComputedStyle(row).backgroundColor==='rgba(0, 0, 0, 0)',
              focused:focused.matches(':focus-visible') && getComputedStyle(focused).boxShadow!=='none',
              boxes:boxes.map(el=>[getComputedStyle(el).appearance,getComputedStyle(el).borderRadius]),
              fits:document.documentElement.scrollWidth<=innerWidth};
          });
          assert.deepEqual(view,{flat:true,focused:true,boxes:kk?Array(4).fill(['none','0px']):[],fits:true},service+' '+theme);
          if(!kk){
            const choice=popup.locator('#bundle-options button[aria-pressed="true"]');
            const face=await choice.evaluate(el=>{
              const s=getComputedStyle(el);
              return [s.backgroundColor,s.color,s.textDecorationLine];
            });
            const pressed=theme==='platinum-dark'?'rgb(22, 22, 22)':'rgb(102, 102, 102)';
            assert.deepEqual(face,[pressed,'rgb(255, 255, 255)','none'],theme+' selected bundle');
          }
          await popup.screenshot({path:join(evidenceDir,'pbp-'+service+'-'+theme+'.png'),fullPage:true});
        }
        assert.deepEqual(clipped,[],service+' keyboard focus and bevel must fit the scrollport');
        if(!kk){
          const bundle=popup.locator('#bookmark-bundles');
          const selected=await popup.locator('#bundle-options button').textContent();
          await bundle.click();
          assert(await popup.locator('#bundle-options').isHidden());
          assert.equal(await bundle.textContent(),selected);
          assert.equal(await result.count(),1);
          await query.fill('');
          await query.press('Enter');
          await result.first().waitFor();
          assert.equal(new URLSearchParams(lastSearch().query).get('bundle'),'3');
          assert(!new URLSearchParams(lastSearch().query).has('q'));
        }
        // Same discard choice as the recent list. Opening a result must not
        // submit the current form or carry an unfinished tag to the other row.
        const draftAddress=origin+'/article-unrelated';
        await popup.locator('#url-input').fill(draftAddress);
        await popup.locator('#title-input').fill('Draft before search edit');
        await popup.locator('#tags-input').fill('unsent');
        const confirm=popup.locator('.confirm-popover:not(.is-closing)');
        await pencil.click();
        await confirm.locator('.confirm-no').click();
        assert.equal(await popup.locator('#title-input').inputValue(),'Draft before search edit');
        assert.equal(await popup.locator('#tags-input').inputValue(),'unsent');
        assert.equal(await popup.locator('#url-input').inputValue(),draftAddress);
        const editAt=requests.length;
        if(!kk){
          let finish;
          holdLinkdingCheck={url:address,promise:new Promise(resolve=>{finish=resolve;})};
          try{
            await pencil.click();
            await confirm.locator('.confirm-yes').click();
            await until(()=>requests.slice(editAt).some(r=>new URLSearchParams(r.query).get('url')===address),'held edit');
            await popup.locator('#title-input').fill('Typed during lookup');
          }finally{holdLinkdingCheck=null;finish();}
          await popup.waitForFunction(()=>!document.querySelector('#inline-results [aria-busy="true"]'));
          assert.equal(await popup.locator('#title-input').inputValue(),'Typed during lookup');
          assert.equal(await popup.locator('#url-input').inputValue(),draftAddress);
        }
        await pencil.click();
        await confirm.locator('.confirm-yes').click();
        await popup.locator('body[data-edit-mode] .edit-cancel').waitFor({timeout:6000});
        assert.equal(await popup.locator('#title-input').inputValue(),stored.title);
        assert.equal(await popup.locator('#tags-input').inputValue(),'');
        assert.equal(await popup.locator('#url-input').inputValue(),address);
        assert(await popup.evaluate(()=>document.activeElement===document.getElementById('title-input')));
        assert(!requests.slice(editAt).some(r=>r.method!=='GET'));
        await popup.locator('#clear-search').click();
        assert.equal(await result.count(),0);
        await query.fill('slow');
        let release;
        searchWait=new Promise(resolve=>{release=resolve;});
        try{
          await popup.locator('#inline-search').click();
          await until(()=>new URLSearchParams(lastSearch()?.query).get('q')==='slow','held search');
          assert(await popup.locator('#inline-search').isDisabled());
          assert.equal(await popup.locator('#inline-search').getAttribute('aria-busy'),'true');
          await popup.evaluate(()=>document.getElementById('inline-search').onclick());
          if(!kk)await query.press('Enter');
          await query.fill('new term');
          assert(await popup.locator('#inline-search').isEnabled());
          assert.equal(await popup.locator('#inline-search').getAttribute('aria-busy'),'false');
          assert.equal(requests.slice(from).filter(r=>new URLSearchParams(r.query).get('q')==='slow').length,1);
        }finally{release();searchWait=null;}
        await popup.locator('#url-input').fill(origin+'/article-other');
        assert(await popup.locator('#native-bookmark').isHidden());
        assert.equal(await popup.locator('#service-summary').textContent(),'');
        assert.equal(await result.count(),0);
        await popup.evaluate(()=>pbpNativeBookmarks.disconnect());
        assert(await popup.evaluate(()=>document.getElementById('search-tools').classList.contains('hidden')&&document.getElementById('bundle-options').hidden
          && !document.getElementById('search-status').textContent && !document.getElementById('search-input').value));
        assert(await popup.evaluate(()=>pbpDiscardPopupDraft()));
        await popup.close();
        if(kk){
          // A different record at the same address must not inherit a star.
          popup=await openOnTab();await settled(popup,'found');
          await popup.locator('#title-input').fill('Mixed draft');
          await popup.locator('#bookmark-star').check();
          await until(()=>worker.evaluate(async url=>Object.values(await chrome.storage.session.get(null))
            .some(r=>r?.pageUrl===url && r.draft?.organize?.favourited===true),address),'star draft');
          await popup.close();
          records[service].delete(String(stored.id));
          stored.id='newid';
          records[service].set(stored.id,stored);
          popup=await openOnTab();await settled(popup,'found');
          await popup.locator('#status-msg').filter({hasText:en.bookmarkCheckChoices.message}).waitFor();
          assert.equal(await popup.locator('#title-input').inputValue(),'Mixed draft');
          assert(await popup.locator('#status-msg button').filter({hasText:en.popupDraftDiscard.message}).isVisible());
          assert(!await popup.locator('#bookmark-star').isChecked());
          assert.equal(await popup.evaluate(()=>pbpNativeBookmarks.changes()),undefined);
          await until(()=>worker.evaluate(async url=>Object.values(await chrome.storage.session.get(null))
            .every(r=>r?.pageUrl!==url || !r.draft?.organize),address),'retire stale choices');
          assert(await popup.evaluate(()=>pbpDiscardPopupDraft()));
          await popup.close();
        }
        // Real non-web popup: recent links and search open pages, never edit
        // through a form the user cannot see.
        popup=await ctx.newPage();
        try{
          await popup.goto(pageUrl+'popup.html');
          await popup.locator('#main-section.unsupported-url').waitFor();
          await popup.locator('#recent-bookmarks a').first().waitFor();
          assert.equal(await popup.locator('#recent-bookmarks button').count(),0);
          await popup.locator('#search-input').fill('Bookmarks');
          await popup.locator('#inline-search').click();
          await popup.locator('#inline-results .recent-bm-item').first().waitFor();
          assert.equal(await popup.locator('#inline-results .recent-bm-edit:visible').count(),0);
          await popup.locator('body').screenshot({path:join(evidenceDir,'non-web-'+service+'.png')});
        }finally{await popup.close();}

        const reader=await ctx.newPage();
        const previous=await worker.evaluate(()=>chrome.storage.local.get('cached_user_tags'));
        try{
          await worker.evaluate(async url=>{
            const {account}=await getCurrentBookmarkAuth();
            await chrome.storage.local.set({md_preview_data_ux:{markdown:'# Runtime article\n\nSynthetic text.',title:'Article',url,baseUrl:url,
              account,tags:[],description:'',source:'local',ts:Date.now()},
              cached_user_tags:{account,counts:{'machine learning':9,'data science':2},timestamp:Date.now()}});
          },address);
          await reader.goto(pageUrl+'md-preview.html?k=ux');
          const el=name=>reader.locator('#reader-bookmark-'+name);
          await reader.locator('#reader-bookmark-edit[aria-busy="false"]').click();
          await el('editor').waitFor();
          assert.equal(await el('lists').isVisible(),kk);
          for(const name of ['open','footer-open'])assert(await el(name).evaluate(btn=>!btn.popoverTargetElement));
          assert.equal(await el('star').isVisible(),kk);
          const tags=el('tags');
          await tags.fill('qa mach');
          await el('suggestions').waitFor();
          await tags.press('Escape');
          assert(await el('editor').isVisible() && !await el('suggestions').isVisible());
          await tags.fill('qa "machine l');
          await el('suggestions').waitFor();
          await tags.press('ArrowDown');
          assert.equal(await el('suggestions').locator('[aria-selected="true"]').textContent(),'machine learning');
          await el('editor').screenshot({path:join(evidenceDir,'reader-'+service+'-tags.png')});
          if(kk){
            await reader.evaluate(()=>document.documentElement.dataset.readerTheme='platinum');
            const selected=el('suggestions').locator('[aria-selected="true"]');
            await el('editor').screenshot({path:join(evidenceDir,'reader-karakeep-tags-platinum.png')});
            const menu=await selected.evaluate(option=>{
              const list=option.parentElement, panel=getComputedStyle(list), row=getComputedStyle(option);
              const sample=document.createElement('span');
              sample.style.cssText='background:var(--pt-sel-bg);color:var(--pt-sel-fg)';
              list.appendChild(sample);
              const expected=getComputedStyle(sample);
              const reverse=row.backgroundColor===expected.backgroundColor && row.color===expected.color && row.color!==row.backgroundColor;
              sample.remove();
              return {radius:[panel.borderRadius,row.borderRadius],inset:panel.padding,shadow:panel.boxShadow!=='none',reverse,
                scroll:getComputedStyle(list,'::-webkit-scrollbar').width};
            });
            await reader.emulateMedia({forcedColors:'active'});
            const contrast=await selected.evaluate(option=>{
              const row=getComputedStyle(option);
              return matchMedia('(forced-colors: active)').matches && row.outlineStyle==='solid' && parseFloat(row.outlineWidth)>=2
                && row.outlineColor!==getComputedStyle(option.parentElement).backgroundColor;
            });
            await el('editor').screenshot({path:join(evidenceDir,'reader-karakeep-tags-contrast.png')});
            // A forced Canvas backplate can hide all the glyphs even if CSS
            // reports contrasting colors. Look for strokes across a scanline,
            // not just the two edges of an opaque rectangle.
            const {width,height,data}=PNG.sync.read(await selected.screenshot());
            let strokes=0;
            for(let y=4;y<height-4;y++){
              let edges=0;
              for(let x=5;x<width-4;x++){
                const i=(y*width+x)*4;
                if([0,1,2].some(c=>Math.abs(data[i+c]-data[i+c-4])>64))edges++;
              }
              strokes=Math.max(strokes,edges);
            }
            assert(strokes>6,'selected suggestion has no legible text in forced colors');
            await reader.emulateMedia({forcedColors:'none'});
            assert.deepEqual({menu,contrast},{menu:{radius:['0px','0px'],inset:'2px',shadow:true,reverse:true,scroll:'12px'},contrast:true});
          }
          await tags.press('Enter');
          assert.equal(await tags.inputValue(),'qa "machine learning" ');
          await tags.fill('qa "machine learning" mach');
          assert(!await el('suggestions').isVisible());
          await tags.fill('qa "machine learning"');
          const start=requests.length;
          await tags.dispatchEvent('keydown',{key:'Enter',ctrlKey:true,isComposing:true});
          assert(await el('editor').isVisible());
          if(kk){
            await el('star').check();
            await reader.evaluate(()=>delete document.documentElement.dataset.readerTheme);
            const listFace=()=>el('lists').evaluate(async btn=>{
              await Promise.allSettled(btn.getAnimations().map(a=>a.finished));
              return getComputedStyle(btn).backgroundColor;
            });
            const closed=await listFace();
            await el('lists').click();
            await reader.mouse.move(0,0);
            const lists=el('manual-lists').locator('input');
            await lists.first().waitFor();
            assert.notEqual(await listFace(),closed,'expanded lists need a visible state');
            assert.deepEqual(await lists.evaluateAll(items=>items.map(el=>el.checked)),[false,false,false]);
            await lists.nth(0).check();
            await lists.nth(1).check();
            await reader.setViewportSize({width:360,height:620});
            await reader.evaluate(()=>document.documentElement.dataset.readerTheme='platinum');
            await el('editor').screenshot({path:join(evidenceDir,'reader-karakeep-lists.png')});
            assert(await el('editor').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
            unavailableList='b';
            try{
              await el('title').press('Control+Enter');
              await el('editor-status').filter({hasText:en.bookmarkPartialLists.message}).waitFor({timeout:8000});
            }finally{unavailableList=null;}
            await lists.first().waitFor();
            assert.deepEqual(await lists.evaluateAll(items=>items.map(el=>el.checked)),[true,true,false]);
            assert(stored.favourited);
            assert(listMembers.has('a/'+stored.id) && !listMembers.has('b/'+stored.id));
          }else assert(!requests.slice(start).some(r=>r.method!=='GET'));
          const retry=requests.length;
          await el('title').press('Meta+Enter');
          await el('editor').waitFor({state:'hidden',timeout:8000});
          if(kk){
            assert(listMembers.has('b/'+stored.id));
            assert.deepEqual(requests.slice(retry).filter(r=>r.method!=='GET' && r.path.startsWith('lists/')).map(r=>r.path),
              ['lists/b/bookmarks/'+stored.id]);
          }
          assert.deepEqual(kk?stored.tags.map(t=>t.name):stored.tag_names,['qa','machine learning']);
        }finally{
          await reader.close();
          await worker.evaluate(async old=>{
            await chrome.storage.local.remove(['md_preview_data_ux','cached_user_tags']);
            await chrome.storage.local.set(old);
          },previous);
        }
        // The older popup cannot keep offering archive after another client
        // deletes the record. A clean form refreshes to Save without a write.
        await forgetLookups();
        popup=await openOnTab();await settled(popup,'found');
        if(kk)records[service].set('other',{...stored,id:'other',content:{...stored.content,url:origin+'/article-other'}});
        const removed=popup.locator('#inline-results .recent-bm-edit').first();
        await popup.locator('#search-input').fill('Bookmarks');
        await popup.locator('#inline-search').click();
        await removed.waitFor();
        const matches=await popup.locator('#inline-results .recent-bm-item').count();
        assert.equal(matches,kk?2:1);
        records[service].delete(String(stored.id));
        const deletedAt=requests.length;
        await removed.click();
        await popup.waitForFunction(()=>!document.querySelector('#inline-results [aria-busy="true"]'));
        assert.equal(await popup.locator('#inline-results .recent-bm-item').count(),matches-1);
        assert.equal(await popup.locator('#search-status').textContent(),await popup.evaluate(n=>
          n?t('bookmarkSearchResults',String(n)):t('bookmarkNoResults'),matches-1));
        assert.equal(await popup.locator('#url-input').inputValue(),address);
        if(kk)records[service].delete('other');
        await popup.locator('#bookmark-archive').click();
        await settled(popup,'missing');
        assert(await popup.locator('#bookmark-archive').isHidden());
        assert(!requests.slice(deletedAt).some(r=>r.method!=='GET'));
        await popup.close();
      }
    }finally{
      privateLists.length=0;listMembers.clear();
      await worker.evaluate(async({keys,prior})=>{await chrome.storage.local.remove(keys);await chrome.storage.local.set(prior);},{keys:Object.keys(flags),prior});
    }
  });
  await block('web views and linkding rule tags',['karakeep','linkding'],async()=>{
    const flags={optShowSearch:true,optShowSuggestTags:true,optShowQuickLinks:true,optLang:'en'};
    const prior=await worker.evaluate(keys=>chrome.storage.local.get(keys),Object.keys(flags));
    const address=origin+'/article-rules';
    const checks=()=>requests.filter(r=>r.path==='bookmarks/check/'&&new URLSearchParams(r.query).get('url')===address).length;
    await worker.evaluate(values=>chrome.storage.local.set(values),flags);
    try{
      await article.goto(address);
      const before=checks();
      let popup=await openOnTab();await settled(popup,'missing');
      const tags='#pinboard-suggest-tags .stag';
      assert.deepEqual(await popup.locator(tags).evaluateAll(nodes=>nodes.map(el=>el.dataset.tag)),['Study notes','reading','docs']);
      assert.deepEqual(await popup.evaluate(()=>currentTags),[],'rule hints silently edited the draft');
      assert.equal(await popup.locator('#pinboard-suggest-tags').getAttribute('aria-busy'),'false');
      assert(!await popup.locator('#existing-info .action-link').count());
      await popup.setViewportSize({width:420,height:780});
      // A delayed dictionary must update the action, its accessible name
      // and the adjacent shortcut without re-fetching the rule tags.
      assert(await popup.evaluate(async()=>{
        for(const optLang of ['zh_CN','ru','en']){
          await chrome.storage.local.set({optLang});await _refreshI18nAsync();
          const add=document.getElementById('add-all-suggest');
          if(add.textContent!==t('addAll') || add.getAttribute('aria-label')!==t('addAll')
              || document.querySelector('#pinboard-suggest-tags .alt-num-hint')?.textContent!==t('kbdAltTagHint'))return false;
        }
        return true;
      }),'mixed-language rule actions');
      await popup.screenshot({path:join(evidenceDir,'pbp-linkding-rules.png')});
      await popup.close();
      // A worker restart restores its session copy. This must not reload the page on linkding.
      await worker.evaluate(async()=>{await _statusMirrorTail;statusCache.clear();});
      popup=await openOnTab();await settled(popup,'missing');
      assert.equal(await popup.locator(tags).count(),3);
      assert.equal(checks()-before,1,'suggestions requested the page a second time');
      await popup.locator(tags).first().click();
      assert.deepEqual(await popup.evaluate(()=>currentTags),['Study notes']);
      await popup.locator('#add-all-suggest').click();
      assert.deepEqual(await popup.evaluate(()=>currentTags),['Study notes','reading','docs']);
      assert.equal(await popup.locator(tags+':disabled').count(),3);
      assert(await popup.locator('#add-all-suggest').isDisabled());
      await popup.evaluate(()=>removeTag('reading'));
      assert(await popup.locator('#add-all-suggest').isEnabled());
      await popup.locator('#add-all-suggest').click();
      // Hold a direct refresh until after the address changes. The new form
      // must not acquire either the old suggestions or the old details button.
      const now=serverNow();
      records.linkding.set('17',{id:17,url:address,title:'Saved',notes:'',description:'',tag_names:['reading'],
        shared:false,unread:false,is_archived:false,date_added:now,date_modified:now});
      const fresh=()=>popup.evaluate(url=>checkExistingBookmark(pbpBookmarkConnection(settings).token,url,null,true),address);
      await fresh();
      assert.equal(await popup.locator(tags).count(),3,'direct response lost rule tags');
      assert(await popup.locator('#existing-info .action-link').isVisible());
      assert(await popup.locator(tags+'[data-tag="reading"]').isDisabled(),'a stored tag was offered again');
      let release;
      holdLinkdingCheck={url:address,promise:new Promise(resolve=>{release=resolve;})};
      const mark=checks();
      const late=fresh();
      try{
        await until(()=>checks()>mark,'held linkding refresh');
        await popup.locator('#url-input').fill(origin+'/article-other');
      }finally{holdLinkdingCheck=null;release();}
      assert.equal((await late).status,'stale');
      assert(await popup.locator('#suggest-row').isHidden());
      assert.equal(await popup.locator(tags).count(),0,'old tags kept keyboard shortcuts');
      assert.equal(await popup.locator('#existing-info .action-link').count(),0,'late response restored a stale detail button');
      // The address edit belongs to a draft. Discard it so the next popup
      // exercises the disabled switch on the actual rule-matching page.
      assert(await popup.evaluate(()=>pbpDiscardPopupDraft()));
      await popup.close();
      await worker.evaluate(()=>chrome.storage.local.set({optShowSuggestTags:false}));
      await article.goto(origin+'/article-rules');
      await forgetLookups();
      popup=await openOnTab();await settled(popup,'found');
      assert(await popup.locator('#suggest-row').isHidden());
      assert.equal(await popup.locator(tags).count(),0);
      await popup.locator('#delete-btn').click();
      await popup.locator('.confirm-yes').click();
      await popup.locator('#existing-info .action-link').waitFor({state:'detached'});
      assert(!records.linkding.has('17'));
      await popup.close();
      await worker.evaluate(()=>chrome.storage.local.set({optShowSuggestTags:true}));
      const previous=await worker.evaluate(async()=>(await pbpReadBookmarkConnection()).account);
      for(const service of ['linkding','karakeep']){
        await ensureConnected(service);
        const options=await openOptions();
        const hidden=await options.evaluate(()=>['opt-show-search','opt-show-suggest-tags','opt-show-badge'].map(id=>document.getElementById(id).closest('.pref-row').hidden));
        assert.deepEqual(hidden,[false,service==='karakeep',true]);
        await options.close();
        await article.goto(origin+'/article-search');
        popup=await openOnTab();await settled(popup,'missing');
        await popup.setViewportSize({width:420,height:780});
        const locales=['de','fr','ja','pl','ru','zh_CN','zh_HK','zh_TW','en'];
        const layouts=await popup.evaluate(async locales=>{
          const results=[];
          for(const optLang of locales){
            await chrome.storage.local.set({optLang});await _refreshI18nAsync();
            const row=document.querySelector('.quick-links');
            const box=row.getBoundingClientRect();
            const links=[...row.querySelectorAll('a')];
            results.push({lang:_i18nMessagesLang,fit:links.every(a=>{
              const b=a.getBoundingClientRect();
              return a.textContent&&b.width>0&&b.left>=box.left-1&&b.right<=box.right+1;
            })});
          }
          return results;
        },locales);
        assert.deepEqual(layouts,locales.map(lang=>({lang,fit:true})),service+' narrow web links');
        const search=popup.locator('#search-input');
        assert(await search.isVisible());
        const query='c++ & #标签?=x/ü';
        await search.fill(' '+query+' ');
        const count=ctx.pages().length;
        await search.dispatchEvent('keydown',{key:'Enter',isComposing:true});
        await search.dispatchEvent('keydown',{key:'Enter',repeat:true});
        if(service==='karakeep'){
          await popup.evaluate(async account=>{
            await pbpOpenBookmarkView(account,'search','stale');
            await pbpOpenBookmarkView(account,'detail','9');
          },previous);
        }
        assert.equal(ctx.pages().length,count,'unexpected navigation during input or from a previous owner');
        await popup.screenshot({path:join(evidenceDir,'pbp-'+service+'-views.png')});
        const path=service==='linkding'?'/linkding/bookmarks':'/karakeep/dashboard/search';
        await checkWebTab(()=>search.press('Enter'),origin+path+'?'+new URLSearchParams({q:query}));
        await checkWebTab(()=>popup.locator('.quick-links [data-i18n="qlArchive"]').click(),origin+(service==='linkding'?'/linkding/bookmarks/archived':'/karakeep/dashboard/archive'));
        await popup.close();
      }
    }finally{
      await worker.evaluate(async({flags,prior})=>{
        await chrome.storage.local.remove(Object.keys(flags).filter(key=>!Object.hasOwn(prior,key)));
        await chrome.storage.local.set(prior);
      },{flags,prior});
    }
    console.log('web views: search, quick links, stale owners, linkding rule tags and session reuse passed');
  });
  await block('access gateway form',['linkding'],async()=>{
    // Access gateway form: validation before any request, Cloudflare headers
    // sealed on Connect, linkding keeps its connection ID for the same URL and token.
    const en=JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8'));
    const options=await openOptions();
    const status=options.locator('#connect-linkding-status');
    const waitStatus=text=>status.filter({hasText:text}).waitFor({timeout:10000}).catch(async error=>{console.error({status:await status.textContent(),errors});throw error;});
    const linkdingAccount=()=>options.evaluate(async()=>pbpBookmarkConnection({...await pbpReadSettingsWithSecrets(SETTINGS_DEFAULTS),bookmarkService:'linkding'}).account);
    const chooseGateway=value=>options.evaluate(value=>{const select=document.getElementById('opt-linkding-gateway');select.value=value;select.dispatchEvent(new Event('change',{bubbles:true}));},value);
    await options.locator('input[name="bookmark-service"][value="linkding"]').check();
    await options.locator('#opt-linkding-url').fill(origin+'/linkding/');
    await options.locator('#opt-linkding-token').fill('fixture-key');
    const before=await linkdingAccount();assert(before,'linkding connection from the main loop is missing');
    gate.linkding=true;
    await options.locator('#connect-linkding').click();
    await waitStatus(en.bookmarkErrGatewayRedirect.message);
    assert.equal((await status.textContent()).trim(),en.bookmarkErrGatewayRedirect.message);
    assert(/address and port/i.test(en.bookmarkErrGatewayRedirect.message)&&en.bookmarkErrGatewayRedirect.message.indexOf('port')<en.bookmarkErrGatewayRedirect.message.indexOf('gateway'),'a redirect must send the user to the address and port before the gateway');
    await chooseGateway('cloudflare');
    const wireBefore=wire.length;
    await options.locator('#connect-linkding').click();
    await waitStatus(en.bookmarkGatewayErrRequired.message);
    assert.equal((await status.textContent()).trim(),en.bookmarkGatewayErrRequired.message);
    assert.equal(wire.length,wireBefore,'an invalid gateway form sent a request');
    assert.equal(await options.locator('#opt-linkding-cf-id').getAttribute('aria-invalid'),'true');
    await options.locator('#opt-linkding-cf-id').fill('fixture-cf-id');
    await options.locator('#opt-linkding-cf-secret').fill('fixture-cf-secret');
    assert(await options.locator('#linkding-connect-pending').isVisible(),'pending gateway change is not shown');
    await options.locator('#connect-linkding').click();
    await waitStatus('Connected');
    assert(await options.locator('#linkding-connect-pending').isHidden(),'pending hint stayed after connecting');
    assert.equal(await linkdingAccount(),before,'same URL and token did not keep the linkding connection ID');
    await options.reload();
    await until(()=>options.evaluate(()=>document.getElementById('opt-linkding-gateway')?.value==='cloudflare'),'gateway type restored');
    assert.equal(await options.locator('#opt-linkding-cf-id').inputValue(),'fixture-cf-id');
    assert.equal(await options.locator('#opt-linkding-cf-secret').inputValue(),'fixture-cf-secret');
    await until(async()=>(await options.locator('#opt-linkding-gateway-btn .listbox-value').textContent()).trim()===en.bookmarkGatewayCloudflare.message,'gateway listbox shows Cloudflare Access');
    assert(await options.locator('#linkding-connect-pending').isHidden(),'restored gateway reads as modified');
    acceptedKeys.add('fixture-key-2');
    // U4: the not-applied warning covers the URL and the token too, not only the gateway.
    await options.locator('#opt-linkding-url').fill(origin+'/linkding/other/');
    assert(await options.locator('#linkding-connect-pending').isVisible(),'a changed URL is not reported as unapplied');
    await options.locator('#opt-linkding-url').fill(origin+'/linkding');
    assert(await options.locator('#linkding-connect-pending').isHidden(),'the saved URL, retyped without its slash, reads as modified');
    await options.locator('#opt-linkding-token').fill('fixture-key-2');
    assert(await options.locator('#linkding-connect-pending').isVisible(),'a changed token is not reported as unapplied');
    await options.locator('#connect-linkding').click();
    await waitStatus('Connected');
    assert(await options.locator('#linkding-connect-pending').isHidden(),'pending hint stayed after connecting a new token');
    const rotated=await linkdingAccount();
    assert(rotated&&rotated!==before,'a new token kept the old linkding connection ID');
    // Editing the form while Connect is in flight abandons it and must not leave "Connecting..." behind.
    await options.evaluate(()=>{document.getElementById('connect-linkding').click();document.getElementById('opt-linkding-token').value='fixture-key-3';});
    await until(async()=>(await status.textContent())==='','abandoned Connect left a stale status');
    await options.setViewportSize({width:400,height:900});
    await chooseGateway('custom');
    assert(await options.locator('#opt-linkding-gw-value-4').isVisible(),'custom header rows are hidden');
    assert(await options.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),'gateway form horizontal overflow');
    assert.equal(wire.filter(w=>w.method==='OPTIONS').length,0,'gateway headers triggered a preflight');
    assert(wire.every(w=>!w.hasCookie),'a gateway request carried cookies');
    assert(!wire.some(w=>w.path==='/cdn-cgi/access/login/fixture'),'gateway redirect was followed');
    gate.linkding=false;await options.close();
    console.log('access gateway form: validation, Cloudflare connect, restore and connection ID reuse passed');
  });
  await block('linkding sharing capability',['linkding'],async()=>{
  // Old envelopes and disabled sharing expose no checkbox in either surface.
  const sharingCredential=await worker.evaluate(async()=>(await loadSettings()).linkdingToken);
  for(const capability of ['missing','disabled']){
    await worker.evaluate(async({credential,capability})=>{const value=JSON.parse(deobfuscateKey(credential));if(capability==='missing')delete value.sharing;else value.sharing=false;await persistSettings({linkdingToken:JSON.stringify(value)});},{credential:sharingCredential,capability});
    await article.bringToFront();const opened=ctx.waitForEvent('page');await worker.evaluate(url=>chrome.tabs.create({url,active:false}),pageUrl+'popup.html');const popup=await opened;
    await popup.waitForFunction(()=>typeof _popupDraftContext!=='undefined'&&_popupDraftContext?.ready===true&&!document.getElementById('submit-btn').disabled);
    assert(await popup.locator('#private-check').isHidden());assert(await popup.locator('#share-check').isHidden());assert(await popup.locator('#private-check').isChecked());await popup.keyboard.press('Alt+p');assert(await popup.locator('#private-check').isChecked(),'Alt+P toggled hidden legacy/disabled Private');await popup.close();
    const auth=await worker.evaluate(()=>getCurrentBookmarkAuth());const url=origin+'/article-'+capability;
    await worker.evaluate(async({account,url})=>chrome.storage.local.set({md_preview_data_sharing:{markdown:'# Fixture',title:'Sharing fixture',url,account,ts:Date.now()}}),{account:auth.account,url});
    const reader=await ctx.newPage();await reader.goto(pageUrl+'md-preview.html?k=sharing');await reader.waitForFunction(()=>document.getElementById('reader-bookmark-edit')?.getAttribute('aria-busy')==='false');await reader.locator('#reader-bookmark-edit').click();await reader.locator('#reader-bookmark-editor:popover-open').waitFor({timeout:5000}).catch(async error=>{console.error({capability,status:await reader.locator('#reader-bookmark-status').textContent(),errors,paths:requests.slice(-5).map(r=>r.path),state:await reader.evaluate(async()=>{const auth=await pbpReadBookmarkConnection();const result=await chrome.runtime.sendMessage({type:'mdReaderBookmarkState',account:auth.account});return {known:result?.known,reason:result?.reason};})});throw error;});assert(await reader.locator('#reader-bookmark-private').isHidden());await reader.close();
    // A forged/stale public choice cannot enable sharing on an unsupported connection.
    const created=await worker.evaluate(url=>submitSaveIntent({mode:'create',url,title:'T',notes:'',tags:'',private:false,toread:false}),url);assert.equal(created.status,'saved');assert.equal([...records.linkding.values()].find(row=>row.url===url).shared,false);
    const row=[...records.linkding.values()].find(row=>row.url===url);row.shared=true;
    const updated=await worker.evaluate(({url,time})=>submitSaveIntent({mode:'update',url,title:'Edit without sharing control',notes:'',tags:'',private:true,toread:false,time}),{url,time:row.date_added});assert.equal(updated.status,'saved');assert(!Object.hasOwn(requests.filter(r=>r.service==='linkding'&&r.method==='PATCH').at(-1).data,'shared'));assert.equal(row.shared,true);records.linkding.delete(String(row.id));
  }
  await worker.evaluate(async credential=>persistSettings({linkdingToken:credential}),sharingCredential);
  const publicUrl=origin+'/article-explicit-shared';
  assert.equal((await worker.evaluate(url=>submitSaveIntent({mode:'create',url,title:'Explicit share',notes:'',tags:'',private:false,toread:false,sharedExplicit:true}),publicUrl)).status,'saved');
  const publicRow=[...records.linkding.values()].find(row=>row.url===publicUrl);assert.equal(publicRow.shared,true,'enabled explicit new sharing was lost');records.linkding.delete(String(publicRow.id));
  console.log('linkding missing/disabled sharing: popup and reader controls hidden, new shared=false, existing shared=true preserved');
  });
  await block('Karakeep create race',[],async()=>{
  // A second client saves after check-url. The server response is authored
  // independently of the submitted fields (Karakeep 0.34.1 B2 shape, verified 2026-11-23).
  const raceUrl=origin+'/article-race';
  raceCreates.set('karakeep:'+raceUrl,{status:200,record:{id:'race1',firstCreatedAt:'2026-10-30T03:05:10.000Z',createdAt:'2026-10-30T03:05:10.654Z',modifiedAt:'2026-10-30T03:05:10.654Z',title:null,archived:false,favourited:true,note:'Server note',summary:null,source:'api',userId:'u1',taggingStatus:'pending',summarizationStatus:'pending',embeddingStatus:'pending',tags:[{id:'race-tag1',name:'existing',attachedBy:'human'}],content:{type:'link',url:raceUrl,title:'Crawled title',description:null,preferredPreview:'reader_view',crawlStatus:'pending'},assets:[],alreadyExists:true}});
  const raceStart=requests.length;
  const raceResult=await worker.evaluate(async({origin,url})=>{
    const client=pbpCreateBookmarkServiceClient({service:'karakeep',baseUrl:origin+'/karakeep/',beforeRequest:async()=>({token:'fixture-key'}),readLaterListId:'later1'});
    const result=await client.save({url,title:'',notes:'',tags:['existing','new'],toread:true});
    await client.save({url,title:'Crawled title',notes:'Server note',tags:result.bookmark.tags},result.bookmark);
    return result;
  },{origin,url:raceUrl});
  assert.equal(raceResult.mutation,'merged');assert.equal(raceResult.status,'saved');
  const raceCalls=requests.slice(raceStart);
  assert.deepEqual(raceCalls[0].data,{type:'link',url:raceUrl,source:'extension'});
  assert.deepEqual(raceCalls.find(r=>r.path==='bookmarks/race1/tags').data,{tags:[{tagName:'new'}]});
  assert(!raceCalls.some(r=>r.method==='DELETE'),'race merge deleted server tags');
  assert(raceCalls.some(r=>r.path==='lists/later1/bookmarks/race1'&&r.method==='PUT'),'Read Later did not continue');
  assert(!Object.hasOwn(raceCalls.find(r=>r.method==='PATCH').data,'title'),'crawled title was written back');
  console.log('Karakeep create race merged safely, preserved tags and continued Read Later');
  });
  await block('linkding merge and server dates',['linkding'],async()=>{
  // linkding 1.47 T7: a repeated POST is still 201 with the original id and
  // date_added. Only the server's own timestamps identify the merged record.
  const linkdingRaceUrl=origin+'/article-linkding-race';
  const linkdingPost={id:11,url:linkdingRaceUrl,title:'T',description:'',notes:'',web_archive_snapshot_url:'https://web.archive.org/web/20261030030122/https://example.com/a',favicon_url:null,preview_image_url:null,is_archived:false,unread:false,shared:false,tag_names:['pbp-research','second'],date_added:'2026-10-30T03:01:22.656384Z',date_modified:'2026-10-30T04:01:22.656384Z',website_title:null,website_description:null};
  raceCreates.set('linkding:'+linkdingRaceUrl,{status:201,record:linkdingPost});
  const linkdingSave=async url=>worker.evaluate(url=>submitSaveIntent({mode:'create',url,title:'T',notes:'',tags:'pbp-research second',private:true,toread:false}),url);
  const linkdingRaceStart=requests.length;
  const linkdingRaceResult=await linkdingSave(linkdingRaceUrl);
  assert.equal(linkdingRaceResult.status,'saved');assert.equal(linkdingRaceResult.mutation,'merged');
  assert(!Object.hasOwn(linkdingRaceResult,'account'),'a merged POST exposed a deletion undo account');
  assert.deepEqual(requests.slice(linkdingRaceStart).map(r=>r.method),['GET','POST']);
  assert(records.linkding.has('11'),'merged bookmark was removed');
  console.log('linkding 201 POST with a one-hour server timestamp gap is merged without deletion undo');
  for(const [label,dates] of [
    ['equal',{date_modified:'2026-10-30T03:01:22.656384Z'}],
    ['milliseconds',{date_modified:'2026-10-30T03:01:22.696Z'}],
    ['two-seconds',{date_modified:'2026-10-30T03:01:24.656Z'}],
    ['missing-modified',{date_modified:undefined}],
    ['invalid-modified',{date_modified:'invalid'}],
    ['missing-added',{date_added:undefined}],
    ['invalid-added',{date_added:'invalid'}]
  ]){
    const url=origin+'/article-linkding-'+label;
    raceCreates.set('linkding:'+url,{status:201,record:{...linkdingPost,id:20+records.linkding.size,url,...dates}});
    const result=await linkdingSave(url);
    assert.equal(result.status,'saved',label);assert.equal(result.mutation,'created',label);
    assert(result.account,label+' create lost its undo account');
  }
  console.log('linkding equal, near-equal, two-second and unparseable server dates remain created');
  });
  await block('linkding multi-line Description',['linkding'],async()=>{
  const en=JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8'));
  // A Description written elsewhere keeps its line breaks. The popup shows
  // them (G24: its Description box is multi-line); a save that leaves the
  // text alone must not flatten it. Hand-written v1.47 record for a URL no lookup has cached yet.
  const multiUrl=origin+'/article-multiline', multiId='40', multiLine='First line\n\n  Second   line';
  await article.goto(multiUrl);
  records.linkding.set(multiId,{id:40,url:multiUrl,title:'Stored title',description:multiLine,notes:'Stored notes',web_archive_snapshot_url:'https://web.archive.org/web/20261030030122/'+multiUrl,favicon_url:null,preview_image_url:null,is_archived:false,unread:false,shared:false,tag_names:['kept'],date_added:'2026-10-30T03:01:22.656384Z',date_modified:'2026-10-30T03:01:22.656384Z',website_title:null,website_description:null});
  const multiPatches=()=>requests.filter(r=>r.service==='linkding'&&r.method==='PATCH'&&r.path==='bookmarks/'+multiId+'/');
  {
    await article.bringToFront();const opened=ctx.waitForEvent('page');await worker.evaluate(url=>chrome.tabs.create({url,active:false}),pageUrl+'popup.html');const popup=await opened;
    await popup.waitForFunction(()=>document.getElementById('existing-banner')&&!document.getElementById('existing-banner').classList.contains('hidden')&&!document.getElementById('submit-btn').disabled);
    await popup.evaluate(()=>{settings.optAutoCloseAfterSave=false;});
    assert.equal(await popup.locator('#linkding-description-input').inputValue(),multiLine,'the popup did not show the stored Description with its line breaks');
    // Another client rewrites the Description after the popup loaded it, and
    // again after the popup's first update. The first press of each round
    // stops and shows the new text (user decision 2026-11-02); the tag-only
    // update then leaves it alone: the popup compares with the text it showed,
    // so it neither flattens the stored value nor writes back the one it loaded.
    const pressStoppedThenSaved=async(label,shownLine)=>{
      const stoppedAt=multiPatches().length;await popup.locator('#submit-btn').click();
      await popup.locator('#status-msg').filter({hasText:en.bookmarkChangedElsewhere.message}).waitFor({timeout:10000}).catch(error=>{throw new Error(label+': no changed-elsewhere stop ('+error.message+')');});
      assert.equal(multiPatches().length,stoppedAt,label+': an update changed elsewhere since it loaded was written');
      assert.equal(await popup.locator('#linkding-description-input').inputValue(),shownLine,label+': the stop did not show the new Description');
      await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
      const before=multiPatches().length;await popup.locator('#submit-btn').click();
      await until(()=>multiPatches().length>before,label);
    };
    const elsewhere=['Changed\n\n  elsewhere','Changed  again'];
    Object.assign(records.linkding.get(multiId),{description:elsewhere[0],date_modified:serverNow()});
    await popup.locator('#tags-input').fill('added');await popup.locator('#tags-input').press('Enter');
    let before;
    await pressStoppedThenSaved('popup tag-only update',elsewhere[0]);
    assert(!Object.hasOwn(multiPatches().at(-1).data,'description'),'a tag-only popup update rewrote the Description');
    assert.equal(records.linkding.get(multiId).description,elsewhere[0],'a tag-only popup update flattened or overwrote the Description');
    assert.deepEqual(records.linkding.get(multiId).tag_names,['kept','added']);
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    Object.assign(records.linkding.get(multiId),{description:elsewhere[1],date_modified:serverNow()});
    await popup.locator('#tags-input').fill('again');await popup.locator('#tags-input').press('Enter');
    await pressStoppedThenSaved('second popup tag-only update',elsewhere[1]);
    assert(!Object.hasOwn(multiPatches().at(-1).data,'description'),'a second tag-only popup update wrote the Description it loaded');
    assert.equal(records.linkding.get(multiId).description,elsewhere[1],'a second tag-only popup update overwrote a Description changed elsewhere');
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    await popup.locator('#linkding-description-input').fill('Edited   description\n\nSecond paragraph ');
    before=multiPatches().length;await popup.locator('#submit-btn').click();
    await until(()=>multiPatches().length>before,'popup Description edit');
    assert.equal(multiPatches().at(-1).data.description,'Edited   description\n\nSecond paragraph','an edited Description was not written as the box showed it');
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    await popup.close();
  }
  // A draft keeps only a Description the user or an AI summary wrote; the one
  // the lookup filled in is read again on the next open. A draft that kept the
  // loaded line restored it as the user's: the lookup then left the box alone
  // and the save overwrote a Description changed elsewhere in the meantime.
  {
    // Drop the worker's cached lookups, as five minutes would (a worker
    // restart keeps the storage.session copy of linkding's), so the reopened
    // popup reads what the server holds now.
    const clearLookups=forgetLookups;
    const storedDraft=()=>worker.evaluate(async url=>Object.values(await chrome.storage.session.get(null)).find(row=>row?.pageUrl===url)?.draft||null,multiUrl);
    const openPopup=async()=>{await article.bringToFront();const opened=ctx.waitForEvent('page');await worker.evaluate(url=>chrome.tabs.create({url,active:false}),pageUrl+'popup.html');const popup=await opened;
      await popup.waitForFunction(()=>document.getElementById('existing-banner')&&!document.getElementById('existing-banner').classList.contains('hidden')&&!document.getElementById('submit-btn').disabled);return popup;};
    Object.assign(records.linkding.get(multiId),{description:multiLine,date_modified:serverNow()});await clearLookups();
    assert.equal(await storedDraft(),null,'an earlier popup left a draft of this page');
    let popup=await openPopup();
    assert.equal(await popup.locator('#linkding-description-input').inputValue(),multiLine);
    await popup.locator('#title-input').fill('Drafted title');
    await until(async()=>(await storedDraft())?.title==='Drafted title','title edit drafted');
    assert(!Object.hasOwn(await storedDraft(),'summary'),'the draft kept the Description the lookup filled in');
    assert.equal(typeof (await storedDraft()).baseVersion,'string','the draft does not say which bookmark its edits were made on');
    await popup.close();
    const elsewhere='Changed\n\n  in another client';
    Object.assign(records.linkding.get(multiId),{description:elsewhere,date_modified:serverNow()});await clearLookups();
    popup=await openPopup();await popup.evaluate(()=>{settings.optAutoCloseAfterSave=false;});
    assert.equal(await popup.locator('#title-input').inputValue(),'Drafted title','the title draft was not restored');
    assert.equal(await popup.locator('#linkding-description-input').inputValue(),elsewhere,'the reopened popup did not show the current Description');
    // The draft's title was typed on the bookmark as the first open loaded it,
    // which has changed since: the first press stops, keeping the title.
    const stoppedAt=multiPatches().length;await popup.locator('#submit-btn').click();
    await popup.locator('#status-msg').filter({hasText:en.bookmarkChangedElsewhere.message}).waitFor({timeout:10000});
    assert.equal(multiPatches().length,stoppedAt,'a restored draft made on an older version was written');
    assert.equal(await popup.locator('#title-input').inputValue(),'Drafted title','the stop dropped the restored title');
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    const before=multiPatches().length;await popup.locator('#submit-btn').click();
    await until(()=>multiPatches().length>before,'update from a restored title draft');
    assert.equal(multiPatches().at(-1).data.title,'Drafted title');
    assert(!Object.hasOwn(multiPatches().at(-1).data,'description'),'a restored title draft rewrote the Description');
    assert.equal(records.linkding.get(multiId).description,elsewhere,'a restored draft overwrote a Description changed elsewhere');
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    await popup.close();
  }
  records.linkding.get(multiId).description=multiLine;
  {
    const account=(await worker.evaluate(()=>getCurrentBookmarkAuth())).account;
    await worker.evaluate(async data=>chrome.storage.local.set({md_preview_data_multiline:{markdown:'# Runtime article',title:'Runtime article',url:data.url,baseUrl:data.url,account:data.account,tags:[],description:'',source:'local',ts:Date.now()}}),{url:multiUrl,account});
    const reader=await ctx.newPage();await reader.goto(pageUrl+'md-preview.html?k=multiline');
    await reader.locator('#reader-bookmark-edit[aria-busy="false"]').click();await reader.locator('#reader-bookmark-editor:popover-open').waitFor();
    assert.equal(await reader.locator('#reader-bookmark-summary').inputValue(),multiLine.replace(/\r\n?/g,'\n').trim(),'the reader did not show the stored Description with its line breaks');
    await reader.locator('#reader-bookmark-title').fill('Reader title edit');
    const before=multiPatches().length;await reader.locator('#reader-bookmark-apply').click();
    await until(()=>multiPatches().length>before,'reader title-only update');
    assert.equal(multiPatches().at(-1).data.title,'Reader title edit');
    assert(!Object.hasOwn(multiPatches().at(-1).data,'description'),'a title-only reader edit rewrote the Description');
    assert.equal(records.linkding.get(multiId).description,multiLine,'a title-only reader edit flattened the Description');
    // Only a Description the user changed is sent, with the line breaks the editor keeps.
    await reader.locator('#reader-bookmark-edit[aria-busy="false"]').click();await reader.locator('#reader-bookmark-editor:popover-open').waitFor();
    await reader.locator('#reader-bookmark-summary').fill('Reader   edited\n\nsecond paragraph ');
    const beforeEdit=multiPatches().length;await reader.locator('#reader-bookmark-apply').click();
    await until(()=>multiPatches().length>beforeEdit,'reader Description edit');
    assert.equal(multiPatches().at(-1).data.description,'Reader   edited\n\nsecond paragraph','an edited reader Description lost its line breaks');
    await reader.close();
  }
  records.linkding.delete(multiId);await article.goto(origin+'/article');
  console.log('linkding multi-line Description: tag-only popup updates keep it, also after a change elsewhere; a reopened title draft shows and keeps the current one; a title-only reader update keeps it; popup and reader edits write their line breaks');
  });
  // A tag longer than PostgreSQL's 64-character column, typed in the popup:
  // the error names it, nothing is queued or offered for a retry, and the
  // form keeps the tag and the bookmark the create left behind, so a shorter
  // tag of 64 code points (128 UTF-16 units) updates that bookmark.
  const STAG_H=18;
  await block('linkding over-long tag',['linkding'],async()=>{
    postgres.linkding=true;
    const tagUrl=origin+'/article-tag-limit', long='research-'+'x'.repeat(59), fits='\u{1F600}'.repeat(64);
    const en=JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8'));
    const expected=en.bookmarkErrTagTooLong.message.replace('$TAG$',[...long].slice(0,40).join('')+'…').replace('$MAX$','64');
    await article.goto(tagUrl);await article.bringToFront();
    const opened=ctx.waitForEvent('page');await worker.evaluate(url=>chrome.tabs.create({url,active:false}),pageUrl+'popup.html');const popup=await opened;
    await popup.waitForFunction(()=>typeof _popupDraftContext!=='undefined'&&_popupDraftContext?.ready===true&&!document.getElementById('submit-btn').disabled);
    await popup.evaluate(()=>{settings.optAutoCloseAfterSave=false;});
    await popup.locator('#tags-input').fill(long);await popup.locator('#tags-input').press('Enter');
    await popup.locator('#submit-btn').click();
    const card=popup.locator('.feedback-card .fc-message').filter({hasText:'64'});
    await card.waitFor({timeout:10000}).catch(async error=>{console.error({body:(await popup.locator('body').innerText()).slice(0,800),errors});throw error;});
    assert.equal((await card.textContent()).trim(),expected);
    const errorCard=popup.locator('.feedback-card',{has:popup.locator('.fc-message',{hasText:'64'})});
    assert.equal(await errorCard.count(),1,JSON.stringify(await popup.locator('.feedback-card').allInnerTexts()));
    assert.equal(await errorCard.locator('.fc-actions button').count(),0,'an over-long tag offered a Retry that fails the same way: '+JSON.stringify(await popup.locator('.feedback-card').allInnerTexts()));
    assert.deepEqual(await worker.evaluate(async()=>(await chrome.storage.local.get('offlineQueue')).offlineQueue||[]),[],'an over-long tag was queued for replay');
    const kept=[...records.linkding.values()].find(row=>row.url===tagUrl);
    assert(kept,'the PostgreSQL create left no bookmark');assert.deepEqual(kept.tag_names,[]);
    await popup.waitForFunction(()=>!document.getElementById('existing-banner').classList.contains('hidden'));
    assert.deepEqual(await popup.locator('#tags-display .tag-item').allTextContents(),[long],'the form lost the tag to shorten');
    // A 68-character tag with no space must not push its chip or its remove button out of a 550px popup.
    await popup.setViewportSize({width:550,height:600});
    const fit=await popup.evaluate(()=>{const rm=document.querySelector('#tags-display .tag-remove').getBoundingClientRect(),hit=document.elementFromPoint(rm.left+rm.width/2,rm.top+rm.height/2);return{scroll:document.documentElement.scrollWidth,inner:innerWidth,left:rm.left,right:rm.right,hitIsRemove:!!hit&&!!hit.closest('.tag-remove')};});
    assert(fit.scroll<=fit.inner&&fit.left>=0&&fit.right<=fit.inner&&fit.hitIsRemove,'a long tag chip overflowed the popup: '+JSON.stringify(fit));
    await popup.locator('#tags-input').press('Backspace');
    // Short tags are not shortened: no ellipsis, the chip is only as high as before (20px), and the remove button
    // sits inside it. ASCII and CJK both, since a CJK glyph's descender is what a too-tight overflow would clip.
    for(const short of ['ab','\u4e2d\u6587\u6807\u7b7e']){
      await popup.locator('#tags-input').fill(short);await popup.locator('#tags-input').press('Enter');
      const chip=await popup.evaluate(()=>{const item=document.querySelector('#tags-display .tag-item'),text=item.querySelector('.tag-text'),rm=item.querySelector('.tag-remove').getBoundingClientRect(),box=item.getBoundingClientRect();return{h:box.height,truncated:text.scrollWidth>text.clientWidth,rmInside:rm.left>=box.left&&rm.right<=box.right};});
      assert(Math.abs(chip.h-20)<=0.5&&!chip.truncated&&chip.rmInside,'a short tag chip changed: '+short+' '+JSON.stringify(chip));
      await popup.locator('#tags-input').press('Backspace');
    }
    // Suggested-tag chips (.stag, here the AI row) share the root cause: a name with no space must not push the chip out.
    // Twice the 68-character tag, so it overflows the row in any font: CI's narrower fallback fits 68 characters in 437px.
    await popup.evaluate(tag=>{document.getElementById('ai-tags-row').classList.remove('hidden');renderAITags([tag,'ab'],false);},long+long);
    const stags=await popup.evaluate(()=>[...document.querySelectorAll('#ai-suggest-tags .stag')].map(el=>{const box=el.getBoundingClientRect();const tx=el.querySelector('.stag-text');return{right:box.right,left:box.left,w:box.width,h:box.height,clipped:tx.scrollWidth>tx.clientWidth,title:tx.title,tag:el.dataset.tag};}));
    assert.equal(stags.length,2);
    assert(stags.every(c=>c.title===c.tag&&c.tag),'a suggested tag chip does not carry its full name as a tooltip: '+JSON.stringify(stags));
    assert(stags.every(c=>c.left>=0&&c.right<=550),'a long suggested tag chip left the popup: '+JSON.stringify(stags));
    assert(stags[0].clipped,'the long suggested tag was not ellipsized '+JSON.stringify(stags));
    assert(!stags[1].clipped&&Math.abs(stags[1].h-STAG_H)<=0.5,'a short suggested tag chip changed: '+JSON.stringify(stags[1]));
    assert((await popup.evaluate(()=>document.documentElement.scrollWidth))<=550,'a long suggested tag widened the popup');
    // A suggestion that carries a usage count keeps the count whole and exactly one 4px gap after the name (the count text
    // starts with a space, which only collapses while the chip lays out as flex), also when the long name is what shrinks.
    await popup.evaluate(tag=>{allUserTagCounts[tag]=7;allUserTagCounts.ab=12;renderAITags([tag,'ab'],false);},long);
    const counted=await popup.evaluate(()=>[...document.querySelectorAll('#ai-suggest-tags .stag')].map(el=>{const box=el.getBoundingClientRect(),txEl=el.querySelector('.stag-text'),tx={right:txEl.getBoundingClientRect().right-parseFloat(getComputedStyle(txEl).paddingRight)},c=el.querySelector('.ac-count'),r=document.createRange(),n=c.firstChild;let i=0;while(i<n.data.length&&/\s/.test(n.data[i]))i++;r.setStart(n,i);r.setEnd(n,i+1);const ink=r.getBoundingClientRect(),cb=c.getBoundingClientRect();return{gap:ink.left-tx.right,countInside:cb.right<=box.right+0.5&&cb.right<=550,right:box.right,first:n.data[i]};}));
    assert(counted.every(c=>Math.abs(c.gap-4)<=0.5&&c.countInside&&c.right<=550),'a counted suggestion changed its name/count spacing or lost its count: '+JSON.stringify(counted));
    assert(counted.every(c=>c.first==='('),'the count text did not start with its parenthesis: '+JSON.stringify(counted));
    // The text boxes clip with overflow:hidden, so they must leave the glyph ink room: a short chip full of descenders
    // (j g y p) paints the same with the clip and without it, at fractional device pixel ratios too, and the chip keeps
    // the size it has when the text box has no ink padding.
    await popup.evaluate(()=>{renderAITags(['jgyp'],false);});
    await popup.locator('#tags-input').fill('jgyp');await popup.locator('#tags-input').press('Enter');
    // Playwright resets device metrics around an element screenshot, so fractional DPRs cannot be compared pixel for pixel
    // here; the geometric form of the same promise holds at any DPR: the clip box (padding box) covers the line box the
    // glyphs are laid out in with room to spare vertically, and one pixel to each side.
    for(const sel of ['#ai-suggest-tags .stag','#tags-display .tag-item']){
      const textSel=sel+' '+(sel.includes('stag')?'.stag-text':'.tag-text');
      const shot=async overflow=>{await popup.evaluate(([q,o])=>{document.querySelector(q).style.setProperty('overflow',o,'important');},[textSel,overflow]);return popup.locator(sel).first().screenshot({animations:'disabled'});};
      const clipped=await shot('hidden'),open=await shot('visible');
      await popup.evaluate(q=>document.querySelector(q).style.removeProperty('overflow'),textSel);
      // Clipping can re-rasterize an edge pixel by a few levels; a cut descender or hook is a full-ink pixel.
      const worst=await popup.evaluate(async([a,b])=>{const load=async data=>{const img=new Image();img.src='data:image/png;base64,'+data;await img.decode();const c=document.createElement('canvas');c.width=img.width;c.height=img.height;const x=c.getContext('2d');x.drawImage(img,0,0);return x.getImageData(0,0,c.width,c.height);};const p=await load(a),q=await load(b);if(p.width!==q.width||p.height!==q.height)return 255;let m=0;for(let k=0;k<p.data.length;k++)m=Math.max(m,Math.abs(p.data[k]-q.data[k]));return m;},[clipped.toString('base64'),open.toString('base64')]);
      assert(worst<=32,'clipped chip text differs from unclipped (descender or hook cut, max channel delta '+worst+') for '+sel);
    }
    const ink=await popup.evaluate(()=>['.stag-text','.tag-text'].map(c=>{const cs=getComputedStyle(document.querySelector(c));return{c,padL:parseFloat(cs.paddingLeft),padR:parseFloat(cs.paddingRight),mL:parseFloat(cs.marginLeft),padT:parseFloat(cs.paddingTop),mT:parseFloat(cs.marginTop)};}));
    assert(ink.every(c=>c.padL>=1&&c.padR>=1&&c.mL===-c.padL&&(c.c==='.tag-text'||(c.padT>=2&&c.mT===-c.padT))),'the clipped chip text leaves no ink room: '+JSON.stringify(ink));
    const tight=await popup.evaluate(()=>['#ai-suggest-tags .stag','#tags-display .tag-item'].map(sel=>{const el=document.querySelector(sel),tx=el.querySelector('.stag-text,.tag-text'),w=()=>el.getBoundingClientRect(),a=w();const keep=[tx.style.padding,tx.style.margin];tx.style.padding='0';tx.style.margin='0';const b=w();tx.style.padding=keep[0];tx.style.margin=keep[1];return{sel,dw:a.width-b.width,dh:a.height-b.height};}));
    assert(tight.every(c=>Math.abs(c.dw)<=0.01&&Math.abs(c.dh)<=0.01),'the ink padding changed the chip size: '+JSON.stringify(tight));
    await popup.locator('#tags-input').press('Backspace');
    // A custom preset name with no space ellipsizes inside the popup and the full name stays reachable.
    await popup.evaluate(name=>{document.getElementById('tag-presets').textContent='';settings.tagPresets=name+': a, b';setupTagPresets();},'preset-'+'y'.repeat(140));   // 140: fits no font's 550px popup
    const preset=await popup.evaluate(()=>{const b=document.querySelector('#tag-presets .preset-btn'),r=b.getBoundingClientRect(),t=b.querySelector('.preset-text');return{right:r.right,left:r.left,clipped:t.scrollWidth>t.clientWidth,scroll:document.documentElement.scrollWidth,name:b.textContent.length};});
    assert(preset.right<=550&&preset.left>=0&&preset.scroll<=550&&preset.clipped&&preset.name>70,'a long preset name left the popup: '+JSON.stringify(preset));
    await popup.locator('#tags-input').fill(fits);await popup.locator('#tags-input').press('Enter');
    const before=requests.length;await popup.locator('#submit-btn').click();
    await until(()=>JSON.stringify(kept.tag_names)===JSON.stringify([fits]),'the shortened tag updated the kept bookmark');
    assert.deepEqual(requests.slice(before).filter(r=>r.service==='linkding'&&r.method!=='GET').map(r=>[r.method,r.path]),[['PATCH','bookmarks/'+kept.id+'/']],'the shortened save did not update the kept bookmark once');
    // The same server page with tags that fit is an outage: queued for retry.
    down.linkding=true;
    await popup.locator('#tags-input').fill('work');await popup.locator('#tags-input').press('Enter');
    await popup.locator('#submit-btn').click();
    const queuedCard=popup.locator('.feedback-card[data-variant="warning"] .fc-message');
    await queuedCard.waitFor({timeout:10000});
    assert.equal((await queuedCard.textContent()).trim(),en.saveQueuedServer.message);
    const queue=await worker.evaluate(async()=>(await chrome.storage.local.get('offlineQueue')).offlineQueue||[]);
    assert.deepEqual(queue.map(item=>[item.url,item.tags]),[[tagUrl,fits+' work']],'a server error without an over-long tag was not queued');
    await worker.evaluate(()=>chrome.storage.local.set({offlineQueue:[]}));down.linkding=false;
    await popup.close();records.linkding.delete(String(kept.id));postgres.linkding=false;
    await forgetLookups();await article.goto(origin+'/article');
    console.log('linkding over-long tag on PostgreSQL: the 500 names the tag, nothing is queued or offered for retry, the form updates the kept bookmark with a 64-code-point tag, and the same 500 without an over-long tag is queued');
  });
  // A page the extension may not read (the localhost name was never granted)
  // leaves the popup nothing to vouch for: the create sends no Description
  // and no disable_scraping, and linkding fills in the page's own meta
  // description. The reader has no page description of its own either, so a
  // reader save without a popup draft does the same.
  await block('linkding unknown Description',['linkding'],async()=>{
  {
    const unreadUrl=unreadOrigin+'/article-meta';
    await article.goto(unreadUrl);await article.bringToFront();
    const opened=ctx.waitForEvent('page');await worker.evaluate(url=>chrome.tabs.create({url,active:false}),pageUrl+'popup.html');const popup=await opened;
    await popup.waitForFunction(()=>typeof _popupDraftContext!=='undefined'&&_popupDraftContext?.ready===true&&!document.getElementById('submit-btn').disabled);
    await popup.evaluate(()=>{settings.optAutoCloseAfterSave=false;});
    assert.equal(await popup.locator('#url-input').inputValue(),unreadUrl);
    assert.equal(await popup.locator('#linkding-description-input').inputValue(),'','the popup showed a Description it could not read');
    const before=requests.length;await popup.locator('#submit-btn').click();
    await until(()=>linkdingCreates(before).length>0,'popup create for an unread page');
    const create=linkdingCreates(before)[0];
    assert.equal(create.query,'','an unread page still asked linkding not to scrape');
    assert(!Object.hasOwn(create.data,'description'),'an unread page sent a Description');
    const row=[...records.linkding.values()].find(b=>b.url===unreadUrl);
    assert.equal(row?.description,'Server-scraped description','linkding did not fill in the Description itself');
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    await popup.close();records.linkding.delete(String(row.id));
  }
  {
    const readerUrl=origin+'/article-meta?reader';
    const account=(await worker.evaluate(()=>getCurrentBookmarkAuth())).account;
    await worker.evaluate(async data=>chrome.storage.local.set({md_preview_data_scrape:{markdown:'# Meta article',title:'Meta article',url:data.url,baseUrl:data.url,account:data.account,tags:[],description:'',source:'local',ts:Date.now()}}),{url:readerUrl,account});
    const reader=await ctx.newPage();await reader.goto(pageUrl+'md-preview.html?k=scrape');
    const before=requests.length;await reader.locator('#reader-bookmark-save[aria-busy="false"]').click();
    await until(()=>linkdingCreates(before).length>0,'reader create without a popup draft');
    const create=linkdingCreates(before)[0];
    assert.equal(create.data.url,readerUrl);
    assert.equal(create.query,'','a reader save without a Description asked linkding not to scrape');
    assert(!Object.hasOwn(create.data,'description'),'a reader save invented a Description');
    const row=[...records.linkding.values()].find(b=>b.url===readerUrl);
    assert.equal(row?.description,'Server-scraped description','linkding did not fill in the reader save Description');
    await reader.close();records.linkding.delete(String(row.id));
  }
  await article.goto(origin+'/article');
  console.log('linkding unknown Description: an unread popup page and a draft-free reader save let linkding scrape it');
  });
  // Before the Description became optional, every save without one wrote "",
  // pages the extension could not read included, so a queued "" is ambiguous:
  // known empty or never read. Replay cannot tell them apart and keeps what
  // those versions did: an explicit empty Description sent with
  // disable_scraping, not "unknown" for linkding to scrape. Hand-written
  // storage shape; the account binding is the connection identity the queue keeps.
  await block('linkding queued empty Description',['linkding'],async()=>{
    const queuedUrl=origin+'/article-meta?queued-empty';
    const account=(await worker.evaluate(()=>getCurrentBookmarkAuth())).account;
    const record={queueId:'legacy-empty',queuedAt:1,account,mode:'merge',url:queuedUrl,title:'Queued title',notes:'',summary:'',tags:'queued',private:true,toread:false};
    await worker.evaluate(async item=>chrome.storage.local.set({offlineQueue:[item]}),record);
    const before=requests.length;
    const outcome=await worker.evaluate(()=>retryOfflineItem('legacy-empty'));
    assert.equal(outcome.ok,true,'the queued record was not delivered: '+JSON.stringify(outcome));
    const create=linkdingCreates(before)[0];
    assert.equal(create?.data.url,queuedUrl);
    assert.equal(create.query,'?disable_scraping','a queued empty Description let linkding scrape');
    assert(Object.hasOwn(create.data,'description')&&create.data.description==='','a queued empty Description was not sent as empty');
    const row=[...records.linkding.values()].find(b=>b.url===queuedUrl);
    assert.equal(row?.description,'','a queued "" did not stay an explicit empty Description');
    records.linkding.delete(String(row.id));
    assert.deepEqual(await worker.evaluate(async()=>(await chrome.storage.local.get('offlineQueue')).offlineQueue||[]),[],'the delivered record stayed queued');
    console.log('linkding queued empty Description: a record queued with "" replays as an explicit empty Description');
  });
  // A draft made by editing a recent bookmark is kept for the tab the popup was
  // opened on but holds that bookmark's URL. The tab's meta description is the
  // tab's, not that bookmark's: once the bookmark is gone (deleted elsewhere)
  // the restored form creates it again and must leave the Description to
  // linkding, which reads the page it is given. The same draft on the tab's own
  // URL still takes the meta description, as a first open does.
  await block('linkding restored draft for another URL',['linkding'],async()=>{
    const tabUrl=origin+'/article-meta', recentUrl=origin+'/article-recent', recentId='50';
    records.linkding.set(recentId,{id:50,url:recentUrl,title:'Recent title',description:'Stored recent description',notes:'',web_archive_snapshot_url:null,favicon_url:null,preview_image_url:null,is_archived:false,unread:false,shared:false,tag_names:['kept'],date_added:serverNow(),date_modified:serverNow(),website_title:null,website_description:null});
    await worker.evaluate(()=>chrome.storage.local.set({optShowRecent:true}));
    await article.goto(tabUrl);
    let popup=await openOnTab();
    assert.equal(await popup.locator('#linkding-description-input').inputValue(),'Server-scraped description','a first open did not take its own page description');
    // The list is newest first, so the bookmark made for this case leads it.
    await popup.locator('.recent-bm-row:has(a[href="'+recentUrl+'"]) .recent-bm-edit').click({timeout:8000}).catch(async error=>{console.error({recent:await popup.locator('#recent-bookmarks a').evaluateAll(links=>links.map(a=>a.getAttribute('href'))),errors});throw error;});
    await popup.waitForFunction(()=>document.getElementById('title-input').value==='Recent title'&&!document.getElementById('existing-banner').classList.contains('hidden'));
    assert.equal(await popup.locator('#linkding-description-input').inputValue(),'Stored recent description','editing a recent bookmark did not show its stored Description');
    await popup.locator('#tags-input').fill('drafted');await popup.locator('#tags-input').press('Enter');
    await until(async()=>{const d=await draftFor(tabUrl);return d?.url===recentUrl&&d.tags.includes('drafted');},'recent-bookmark edit drafted for the tab');
    assert(!Object.hasOwn(await draftFor(tabUrl),'summary'),'the draft kept the Description the lookup filled in');
    await popup.close();
    records.linkding.delete(recentId);await forgetLookups();
    popup=await openOnTab();
    assert.equal(await popup.locator('#url-input').inputValue(),recentUrl,'the draft for the tab was not restored');
    await settled(popup,'missing');
    assert.equal(await popup.locator('#linkding-description-input').inputValue(),'',"the tab's description filled another bookmark's Description");
    // The draft changed only the tags: the tab's title and notes are not that
    // bookmark's. With the bookmark gone the form keeps the title and notes
    // the draft row held for it, unmarked, instead of the tab's or nothing.
    assert.equal(await popup.locator('#title-input').inputValue(),'Recent title',"the recent bookmark's drafted title was not kept");
    assert.equal(await popup.locator('#description-input').inputValue(),'',"the tab's notes filled another bookmark's notes");
    assert.equal(await popup.evaluate(()=>fieldDirtyFlags['title-input']),false,'the kept title was marked edited');
    const before=requests.length;await popup.locator('#submit-btn').click();
    await until(()=>linkdingCreates(before).length>0,'create from the restored recent-bookmark draft');
    const create=linkdingCreates(before)[0];
    assert.equal(create.data.url,recentUrl);
    assert.equal(create.data.title,'Recent title');
    assert.equal(create.query,'',"the restored draft told linkding not to read the bookmark's own page");
    assert(!Object.hasOwn(create.data,'description'),"the tab's description was sent for another bookmark");
    assert.equal([...records.linkding.values()].find(b=>b.url===recentUrl)?.description,'Recent page description','linkding did not fill in the bookmark Description itself');
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    await popup.close();
    // The same draft shape on the tab's own URL: the meta description still fills the box.
    assert.equal(await draftFor(tabUrl),null,'the delivered recent-bookmark draft was still stored for the tab');
    popup=await openOnTab();
    await popup.locator('#title-input').fill('Same page draft');
    await until(async()=>(await draftFor(tabUrl))?.title==='Same page draft','title edit drafted on the tab itself');
    assert(!Object.hasOwn(await draftFor(tabUrl),'summary'),"the tab's own description was drafted as the user's");
    await popup.close();
    popup=await openOnTab();await settled(popup,'missing');
    assert.equal(await popup.locator('#title-input').inputValue(),'Same page draft','the title draft was not restored');
    assert.equal(await popup.locator('#linkding-description-input').inputValue(),'Server-scraped description','a draft on the tab itself lost its page description');
    const beforeOwn=requests.length;await popup.locator('#submit-btn').click();
    await until(()=>linkdingCreates(beforeOwn).length>0,'create from the restored same-page draft');
    const own=linkdingCreates(beforeOwn)[0];
    assert.deepEqual([own.data.url,own.query,own.data.description],[tabUrl,'?disable_scraping','Server-scraped description'],'a same-page create did not send its known Description');
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    await popup.close();
    for(const row of [...records.linkding.values()].filter(b=>b.url===tabUrl||b.url===recentUrl))records.linkding.delete(String(row.id));
    await worker.evaluate(()=>chrome.storage.local.set({optShowRecent:false}));await article.goto(origin+'/article');
    console.log("linkding restored draft for another URL: the tab's description stays out of the Description, linkding reads the bookmark itself; the tab's own draft still takes it");
  });
  // The box is filled for the page the popup opened on, and that page owns the
  // text. An address typed over it afterwards names another page: a create for
  // it must leave the Description to linkding (no text, no ?disable_scraping),
  // which reads that page itself, not save this page's meta description onto
  // it. Typing the page's own address back (a fragment makes no other page)
  // returns the text, and a Description the lookup filled in for a stored
  // bookmark stays whatever address is typed after it.
  await block('linkding address typed after open',['linkding'],async()=>{
    const tabUrl=origin+'/article-meta', awayUrl=origin+'/article-recent', otherUrl=origin+'/article-away';
    const box=popup=>popup.locator('#linkding-description-input').inputValue();
    const createFrom=async(popup,label)=>{const before=requests.length;await popup.locator('#submit-btn').click();await until(()=>linkdingCreates(before).length>0,label);
      await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));return linkdingCreates(before)[0];};
    await forgetLookups();
    await article.goto(tabUrl);
    let popup=await openOnTab();
    assert.equal(await box(popup),'Server-scraped description','a first open did not take its own page description');
    await popup.locator('#url-input').fill(awayUrl);
    assert.equal(await box(popup),'',"the tab's description stayed in the box of an address typed over it");
    const away=await createFrom(popup,'create for an address typed over the page');
    assert.equal(away.data.url,awayUrl);
    assert.equal(away.query,'',"an address typed over the page told linkding not to read it");
    assert(!Object.hasOwn(away.data,'description'),"the tab's description was sent for another page");
    assert.equal([...records.linkding.values()].find(b=>b.url===awayUrl)?.description,'Recent page description','linkding did not fill in the typed page Description itself');
    await popup.close();
    assert.equal(await draftFor(tabUrl),null,'the delivered draft was still stored for the tab');
    popup=await openOnTab();
    await popup.locator('#url-input').fill(otherUrl);
    assert.equal(await box(popup),'',"the tab's description stayed in the box of a second address");
    await popup.locator('#url-input').fill(tabUrl+'#intro');
    assert.equal(await box(popup),'Server-scraped description',"typing the page's own address back did not return its description");
    await popup.locator('#url-input').fill(tabUrl);
    const back=await createFrom(popup,'create after typing the page address back');
    assert.deepEqual([back.data.url,back.query,back.data.description],[tabUrl,'?disable_scraping','Server-scraped description'],"a create on the page's own address did not send its known Description");
    await popup.close();
    // The bookmark just made stores the very text the page has. Opened again the
    // lookup shows it as the bookmark's own Description, and typing another
    // address leaves it with the bookmark's title and tags.
    popup=await openOnTab();await settled(popup,'found');
    assert.equal(await box(popup),'Server-scraped description','a reopened popup did not show the stored Description');
    await popup.locator('#url-input').fill(otherUrl);
    assert.equal(await box(popup),'Server-scraped description',"an address typed over a stored bookmark took its Description out");
    await popup.evaluate(()=>pbpDiscardPopupDraft());
    assert.equal(await draftFor(tabUrl),null,'the typed address stayed drafted for the tab');
    await popup.close();
    for(const row of [...records.linkding.values()].filter(b=>[tabUrl,awayUrl,otherUrl].includes(b.url)))records.linkding.delete(String(row.id));
    await forgetLookups();await article.goto(origin+'/article');
    console.log("linkding address typed after the popup opened: another page leaves the Description to linkding, the page's own address brings its text back, a stored Description stays");
  });
  // URL cleaning can remove more than the same-page check ignores: aggressive
  // mode takes off ref and source, a custom parameter whatever was listed. The
  // popup puts the cleaned address of its own page in the form, and that is
  // still the page it was opened on: a first open and a restored draft of it
  // take the page's meta description and send it with ?disable_scraping, as an
  // address that needed no cleaning does.
  await block('linkding cleaned page address',['linkding'],async()=>{
    const cleanedUrl=cleanOrigin+'/article-meta', tabUrl=cleanedUrl+'?ref=abc&campaign=spring';
    const meta=pageMetadata('/article-meta');
    await ctx.route(cleanOrigin+'/**',route=>route.fulfill({status:200,contentType:'text/html',body:'<html><head><title>'+meta.title+'</title><meta name="description" content="'+meta.description+'"></head><body><h1>'+meta.title+'</h1></body></html>'}));
    await worker.evaluate(()=>chrome.storage.local.set({urlClean:{enabled:true,onPopupOpen:true,onPaste:true,aggressiveMode:true,customParams:['campaign'],excludeParams:[]}}));
    const createFrom=async(popup,label)=>{const before=requests.length;await popup.locator('#submit-btn').click();await until(()=>linkdingCreates(before).length>0,label);
      await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));await popup.close();return linkdingCreates(before)[0];};
    await article.goto(tabUrl);
    let popup=await openOnTab();
    assert.equal(await popup.locator('#url-input').inputValue(),cleanedUrl,'the popup did not clean the address of its own page');
    assert.equal(await popup.locator('#linkding-description-input').inputValue(),'Server-scraped description',"cleaning the address kept its own page's description out of the box");
    await popup.locator('#title-input').fill('Cleaned page draft');
    await until(async()=>(await draftFor(tabUrl))?.title==='Cleaned page draft','title edit drafted on the cleaned page');
    const drafted=await draftFor(tabUrl);
    assert.equal(drafted.url,cleanedUrl,'the draft did not keep the cleaned address');
    assert(!Object.hasOwn(drafted,'summary'),"the page's own description was drafted as the user's");
    await popup.close();
    popup=await openOnTab();await settled(popup,'missing');
    assert.equal(await popup.locator('#title-input').inputValue(),'Cleaned page draft','the title draft was not restored');
    assert.equal(await popup.locator('#url-input').inputValue(),cleanedUrl,'the restored draft lost the cleaned address');
    assert.equal(await popup.locator('#linkding-description-input').inputValue(),'Server-scraped description','a restored draft of the cleaned page lost its page description');
    const create=await createFrom(popup,'create from the restored draft of a cleaned page');
    assert.deepEqual([create.data.url,create.query,create.data.description],[cleanedUrl,'?disable_scraping','Server-scraped description'],'a create from the cleaned page did not send its known Description');
    for(const row of [...records.linkding.values()].filter(b=>b.url===cleanedUrl))records.linkding.delete(String(row.id));
    // Cleaning settings the popup cannot apply (customParams not a list, as a
    // hand-edited storage or an old backup can leave it): opening runs every
    // cleaning step of showMain, and the form must still open, keep the page's
    // own address, log the failure and save.
    await forgetLookups();await worker.evaluate(()=>{return chrome.storage.local.set({urlClean:{enabled:true,onPopupOpen:true,onPaste:true,aggressiveMode:true,customParams:'campaign',excludeParams:[]}});});
    await worker.evaluate(async()=>{const drafts=Object.entries(await chrome.storage.session.get(null)).filter(([,row])=>row?.pageUrl).map(([key])=>key);if(drafts.length)await chrome.storage.session.remove(drafts);});
    const warnings=[],onPage=page=>page.on('console',message=>{if(message.type()==='warning')warnings.push(message.text());});
    ctx.on('page',onPage);
    try{
      const errorsBefore=errors.length;
      popup=await openOnTab();
      assert.equal(await popup.locator('#url-input').inputValue(),tabUrl,'unusable cleaning settings did not leave the page address as it was');
      assert(warnings.some(text=>text.includes('URL cleaning failed')&&text.includes('TypeError')),'the cleaning failure was not logged: '+JSON.stringify(warnings));
      assert.equal(errors.length,errorsBefore,'opening with unusable cleaning settings threw: '+errors.slice(errorsBefore).join('; '));
      const create=await createFrom(popup,'create with unusable cleaning settings');
      assert.equal(create.data.url,tabUrl,'the form opened on unusable cleaning settings did not save the page address');
    }finally{ctx.off('page',onPage);}
    for(const row of [...records.linkding.values()].filter(b=>b.url===tabUrl))records.linkding.delete(String(row.id));
    await forgetLookups();await worker.evaluate(()=>{return chrome.storage.local.remove('urlClean');});
    await article.goto(origin+'/article');await ctx.unroute(cleanOrigin+'/**');
    console.log("linkding page address cleaned by aggressive mode and a custom parameter: a first open and a restored draft still take the page's description and send it with ?disable_scraping; unusable cleaning settings leave the address as it is and the form saves");
  });
  // The reader of a page reached through a tracking link (G10): its bookmark
  // bar and badge speak in the handoff's cleaned bookmark address, and its
  // export metadata (Markdown front matter) carries linkding's Description as
  // description and its Notes as notes, taken over from the bookmark after a
  // reader save. Another connection's or another address's announcement
  // changes nothing.
  await block('reader export metadata follows its bookmark',['linkding'],async()=>{
    const cleanUrl=origin+'/article-export', trackedUrl=cleanUrl+'?utm_source=feed&utm_medium=social', id='41';
    records.linkding.set(id,{id:41,url:cleanUrl,title:'Stored title',description:'Stored description',notes:'Stored notes',web_archive_snapshot_url:null,favicon_url:null,preview_image_url:null,is_archived:false,unread:false,shared:false,tag_names:['kept'],date_added:'2026-10-30T03:01:22.656384Z',date_modified:'2026-10-30T03:01:22.656384Z',website_title:null,website_description:null});
    const patches=()=>requests.filter(r=>r.service==='linkding'&&r.method==='PATCH'&&r.path==='bookmarks/'+id+'/');
    const account=(await worker.evaluate(()=>getCurrentBookmarkAuth())).account;
    await worker.evaluate(async data=>chrome.storage.local.set({md_preview_data_exportmeta:{markdown:'# Export article\n\nBody.',title:'Export article',url:data.trackedUrl,baseUrl:data.trackedUrl,sourceTabUrl:data.trackedUrl,bookmarkUrl:data.cleanUrl,
      account:data.account,tags:['popup-tag'],description:'Popup notes',bookmarkDraft:{summary:'Popup description',toread:false},source:'local',ts:Date.now()}}),{trackedUrl,cleanUrl,account});
    const reader=await ctx.newPage();await reader.goto(pageUrl+'md-preview.html?k=exportmeta');
    try{
      await reader.locator('#reader-bookmark-edit[aria-busy="false"]').waitFor();
      await reader.locator('#reader-bookmark-section > .bookmark-badge:not([hidden])').waitFor({timeout:10000});
      assert.equal(await reader.locator('.rail-ident .bookmark-badge').count(),0,'redundant .rail-ident bookmark badge returned');
      assert.equal(await reader.locator('#reader-bookmark-later').getAttribute('aria-pressed'),'false');
      // One open of the reader, one lookup of the address: the Save section's metadata line uses the bar's own state (linkding fetches the page on every /check/).
      const checks=()=>requests.filter(r=>r.service==='linkding'&&r.path.startsWith('bookmarks/check')&&new URLSearchParams(r.query).get('url')===cleanUrl).length;
      assert.equal(checks(),1,'opening the reader looked the address up more than once');
      assert.equal(await reader.locator('#reader-bookmark-section > .bookmark-badge .bb-tags').textContent(),'kept','the Save section metadata line does not show the saved tag');
      assert.equal(await reader.locator('#reader-bookmark-section > .bookmark-badge .bb-lock').count(),0,'a linkding bookmark metadata line shows a padlock');
      // The same connection with other settings looks the address up once more.
      const credential=await worker.evaluate(async()=>(await loadSettings()).linkdingToken);
      try{
        await worker.evaluate(async c=>{const v=JSON.parse(deobfuscateKey(c));v.sharing=!v.sharing;await persistSettings({linkdingToken:JSON.stringify(v)});},credential);
        await until(()=>checks()===2,'the reader did not look the address up again after a same-connection change');
        await reader.locator('#reader-bookmark-edit[aria-busy="false"]').waitFor();
      }finally{await worker.evaluate(async c=>persistSettings({linkdingToken:c}),credential);}
      await reader.locator('#reader-bookmark-edit[aria-busy="false"]').waitFor();
      await until(()=>checks()===3,'restoring the connection settings did not look the address up');
      await reader.evaluate(()=>{window.__copied=[];Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.__copied.push(text);}}});});
      const frontMatter=async label=>{
        const before=await reader.evaluate(()=>window.__copied.length);
        await reader.evaluate(()=>document.getElementById('btn-copy-md').click());
        await reader.waitForFunction(n=>window.__copied.length>n,before).catch(error=>{throw new Error(label+': nothing was copied ('+error.message+')');});
        const text=await reader.evaluate(()=>window.__copied.at(-1));
        const fields=Object.fromEntries(text.split('\n---\n')[0].split('\n').slice(1).map(line=>[line.slice(0,line.indexOf(':')),line.slice(line.indexOf(':')+2)]));
        return {tags:fields.tags,description:fields.description,notes:fields.notes,url:fields.url};
      };
      assert.deepEqual(await frontMatter('opened'),{tags:'["popup-tag"]',description:'"Popup description"',notes:'"Popup notes"',url:trackedUrl},'the handoff metadata did not export Description and Notes apart');
      // Announcements for another connection or another address leave it alone.
      await reader.evaluate(({cleanUrl,trackedUrl,account})=>{
        for(const detail of [{url:cleanUrl,account:'linkding:https://other.example/:conn-9'},{url:trackedUrl,account},{url:cleanUrl+'/other',account}])
          document.dispatchEvent(new CustomEvent('pbp:bookmark-changed',{detail:{...detail,bookmark:{tags:['foreign'],notes:'Foreign notes',summary:'Foreign description'}}}));
      },{cleanUrl,trackedUrl,account});
      assert.deepEqual(await frontMatter('foreign announcements'),{tags:'["popup-tag"]',description:'"Popup description"',notes:'"Popup notes"',url:trackedUrl},'another bookmark changed the export metadata');
      await reader.locator('#reader-bookmark-edit[aria-busy="false"]').click();await reader.locator('#reader-bookmark-editor:popover-open').waitFor();
      assert.equal(await reader.locator('#reader-bookmark-tags').inputValue(),'kept','the reader did not open the bookmark stored under the cleaned address');
      await reader.locator('#reader-bookmark-tags').fill('fresh extra');
      await reader.locator('#reader-bookmark-summary').fill('Reader description');
      const before=patches().length;await reader.locator('#reader-bookmark-apply').click();
      await until(()=>patches().length>before,'reader edit of the cleaned-address bookmark');
      assert.deepEqual(records.linkding.get(id).tag_names,['fresh','extra']);
      assert.equal(requests.filter(r=>r.service==='linkding'&&r.method==='POST'&&r.path==='bookmarks/').filter(r=>String(r.data?.url).startsWith(cleanUrl)).length,0,'the reader created a second bookmark');
      await reader.locator('#reader-bookmark-edit[aria-busy="false"]').waitFor();
      await reader.waitForFunction(()=>document.getElementById('reader-bookmark-status')?.textContent!=='');
      assert.deepEqual(await frontMatter('after the reader save'),{tags:'["fresh", "extra"]',description:'"Reader description"',notes:'"Stored notes"',url:trackedUrl},'the export metadata did not take over the saved bookmark');
    }finally{await reader.close();records.linkding.delete(id);}
    console.log('reader of a tracked page: badge, bookmark bar and edit use the cleaned bookmark address; linkding exports Description and Notes apart and takes them over after a reader save; foreign announcements change nothing');
  });
  // Every place the reader rewrites its own slot (md-preview.js) forwards the
  // handoff's bookmarkUrl: the boot-time restore record of an article page and
  // of a committed transcript page, the transcript commit itself, and the
  // video error shell's rebuild-and-reload. A rewrite that drops it sends the
  // next load back to the tracked url (the legacy-slot fallback), where the
  // bookmark is not found and a save creates a duplicate.
  await block('reader slot rewrites keep the bookmark address',['linkding'],async()=>{
    const account=(await worker.evaluate(()=>getCurrentBookmarkAuth())).account;
    const slot=key=>worker.evaluate(async k=>(await chrome.storage.local.get(k))[k]||null,'md_preview_data_'+key);
    const put=(key,value)=>worker.evaluate(async([k,v])=>chrome.storage.local.set({[k]:v}),['md_preview_data_'+key,value]);
    const kept=(row,url,bookmarkUrl,label)=>{
      assert(row,label+': the slot is gone');
      assert.equal(row.bookmarkUrl,bookmarkUrl,label+': the rewrite dropped the bookmark address');
      assert.equal(row.url,url,label+': the rewrite changed the page address highlights are keyed by');
    };
    const cleanUrl=origin+'/article-rewrite', trackedUrl=cleanUrl+'?utm_source=feed';
    const ts=Date.now()-1000;
    await put('rewrite',{markdown:'# Rewrite article\n\nBody.',title:'Rewrite article',url:trackedUrl,baseUrl:trackedUrl,sourceTabUrl:trackedUrl,bookmarkUrl:cleanUrl,
      account,tags:[],description:'',sourceIncognito:false,source:'local',ts});
    const reader=await ctx.newPage();
    try{
      await reader.goto(pageUrl+'md-preview.html?k=rewrite');
      await until(async()=>(await slot('rewrite'))?.restore===true,'the article restore record');
      kept(await slot('rewrite'),trackedUrl,cleanUrl,'article restore record');
      await reader.waitForFunction(()=>typeof window.pbpVideoCommitTranscript==='function');
      assert.equal(await reader.evaluate(()=>window.pbpVideoCommitTranscript('# Transcript\n\nFirst cue.','Rewrite article',{reason:'video-promotion'})),true,'the transcript commit was refused');
      const committed=await slot('rewrite');
      assert.equal(committed?.videoTranscript,true,'the commit wrote no transcript record');
      kept(committed,trackedUrl,cleanUrl,'transcript commit');
      await reader.reload();
      await reader.evaluate(()=>_pbpReaderBoot);
      const restored=await slot('rewrite');
      assert.equal(restored?.videoTranscript,true);
      assert.notEqual(restored.nonce,committed.nonce);
      assert.equal(restored.nonce,await reader.evaluate(()=>window._pbpReaderSlotInfo().pageNonce));
      kept(restored,trackedUrl,cleanUrl,'transcript restore record');
    }finally{await reader.close();await worker.evaluate(()=>chrome.storage.local.remove('md_preview_data_rewrite'));}
    // A video page whose extraction dead-ends and whose captions are not
    // granted: the error shell rebuilds the page as the synthesized article
    // and reloads.
    const videoClean='https://www.youtube.com/watch?v=dQw4w9WgXcQ', videoTracked=videoClean+'&utm_source=feed';
    await put('rewrite-video',{pending:true,engine:'local',source:'local',tabId:987654,url:videoTracked,baseUrl:videoTracked,sourceTabUrl:videoTracked,bookmarkUrl:videoClean,
      title:'Video',sourceIncognito:false,account,tags:[],description:'',ts});
    const video=await ctx.newPage();
    try{
      await video.goto(pageUrl+'md-preview.html?k=rewrite-video');
      // Only the shell's rebuild turns this pending slot into a full one; the
      // reloaded page may at once replace that with its restore record, which
      // copies what the rebuild handed it.
      await until(async()=>(await slot('rewrite-video'))?.restore===true,'the rebuilt video article');
      const before=await slot('rewrite-video');
      kept(before,videoTracked,videoClean,'video error shell rebuild');
      // Reload a video without captions or a source tab. The normal flow is
      // one failed extraction and one synthesized article. Bound any loop by
      // catching the clock up on the third load, then assert we never needed it.
      await video.addInitScript(stamp=>{
        if(location.search!=='?k=rewrite-video')return;
        const n=Number(sessionStorage.getItem('videoLoads'))+1;
        sessionStorage.setItem('videoLoads',String(n));
        Date.now=()=>stamp+(n<=2?-959:n);
      },before.ts);
      await video.reload({waitUntil:'commit'});
      await until(async()=>{const row=await slot('rewrite-video');return row?.restore===true&&row.nonce!==before.nonce;},'the same-tab video fallback after rollback');
      await video.evaluate(()=>_pbpReaderBoot);
      assert.equal(await video.evaluate(()=>sessionStorage.getItem('videoLoads')),'2','reloaded a video shell without making progress');
      assert.equal(await video.evaluate(()=>window.pbpVideoDoc?.kind),'video-fallback');
      const recovered=await slot('rewrite-video');
      kept(recovered,videoTracked,videoClean,'reloaded video fallback');
      assert.equal(recovered.nonce,await video.evaluate(()=>window._pbpReaderSlotInfo().pageNonce));
      assert.equal(await video.evaluate(()=>window.pbpVideoCommitTranscript('First cue.','Video',{reason:'video-promotion'})),true);
      assert.equal((await slot('rewrite-video')).videoTranscript,true);
    }finally{await video.close();await worker.evaluate(()=>chrome.storage.local.remove('md_preview_data_rewrite-video'));}
    // The failed extraction and its fallback article are one opening. With
    // a standing caption grant, only an explicit retry should fetch again.
    const bili='https://www.bilibili.com/video/BV1xx411c7mD';
    await put('rewrite-retry',{pending:true,engine:'local',tabId:987654,url:bili,sourceTabUrl:bili,title:'Video',account,ts});
    const retryPage=await ctx.newPage();
    try{
      await retryPage.addInitScript(()=>{
        if(location.search!=='?k=rewrite-retry')return;
        const contains=chrome.permissions.contains.bind(chrome.permissions);
        chrome.permissions.contains=(opts,...rest)=>opts.origins?.includes('https://api.bilibili.com/*')?Promise.resolve(true):contains(opts,...rest);
        const fetchLocal=window.fetch.bind(window);
        window.fetch=async(input,...rest)=>{
          if(!String(input).startsWith('https://api.bilibili.com/x/web-interface/view?'))return fetchLocal(input,...rest);
          sessionStorage.captionAttempts=String(Number(sessionStorage.captionAttempts||0)+1);
          return new Response(null,{status:503});
        };
      });
      await retryPage.goto(pageUrl+'md-preview.html?k=rewrite-retry',{waitUntil:'commit'});
      const retry=retryPage.locator('.pbv-retry');
      await retry.waitFor({state:'visible'});
      assert.equal(await retryPage.evaluate(()=>window.pbpVideoDoc?.kind),'video-fallback');
      assert.equal(await retryPage.evaluate(()=>sessionStorage.captionAttempts),'1','both shell and article fetched captions');
      await retry.click();
      await retryPage.waitForFunction(()=>sessionStorage.captionAttempts==='2'&&window.pbpVideoSession?.error==='view');
    }finally{await retryPage.close();await worker.evaluate(()=>chrome.storage.local.remove('md_preview_data_rewrite-retry'));}
    console.log('reader slot rewrites (article and transcript restore records, transcript commit, video error shell rebuild) keep the bookmark address and the page address');
  });
  await block('reader transcript reload after a clock rollback',['linkding'],async()=>{
    const account=(await worker.evaluate(()=>getCurrentBookmarkAuth())).account;
    const key='md_preview_data_caption-clock',target=pageUrl+'md-preview.html?k=caption-clock';
    const bookmarkUrl='https://www.youtube.com/watch?v=dQw4w9WgXcQ',url=bookmarkUrl+'&utm_source=feed';
    const slot=()=>worker.evaluate(async k=>(await chrome.storage.local.get(k))[k],key);
    const reader=await ctx.newPage();
    try{
      await worker.evaluate(([k,row])=>chrome.storage.local.set({[k]:row}),[key,{
        title:'Video',markdown:'Original description.',url,sourceTabUrl:url,tabId:987654,bookmarkUrl,
        account,tags:['fixture'],description:'Notes',sourceIncognito:false,source:'local',ts:Date.now()
      }]);
      await reader.goto(target);
      await reader.evaluate(()=>_pbpReaderBoot);
      // Exercise real caption persistence and hydration with an offline track and
      // a precomputed paragraph. No site grant, player, or AI call is needed.
      const commit=(page,switchTrack=false)=>page.evaluate(({url,switchTrack})=>{
        const tracks=[{lang:'en',label:'English',asr:false},{lang:'fr',label:'Français',asr:false}];
        const track=tracks[switchTrack?1:0],meta={title:'Video',url,trackLabel:track.label};
        const segments=[{from:0,to:2,content:switchTrack?'Bonjour.':'First cue'}],aiParas=switchTrack?null:['First cue.'];
        const videoState=pbpVideoStateBuild({detected:pbpVideoDetect(url),track,tracks,segments,aiParas,aiPunct:!switchTrack,meta});
        return window.pbpVideoCommitTranscript(pbpVideoTranscriptMarkdown(segments,meta,aiParas),'Video',
          {reason:switchTrack?'video-track-switch':'video-ai-punctuation',aiPunct:!switchTrack,videoState});
      },{url,switchTrack});
      assert.equal(await commit(reader),true);
      const saved=await slot();
      assert.equal(saved.videoDescriptionMd,'Original description.');
      // Fix just this fixture's wall clock across F5 and Duplicate Tab. The
      // failure must not depend on reload taking less than the clock step.
      const bootTime=saved.ts-959;
      await ctx.addInitScript(({target,bootTime})=>{
        if(location.href===target)Date.now=()=>bootTime;
      },{target,bootTime});
      const boot=async page=>{
        await page.waitForURL(target);
        await page.evaluate(()=>_pbpReaderBoot);
        const info=await page.evaluate(()=>window._pbpReaderSlotInfo());
        assert.equal(info.pageLoadTs,bootTime);
        return info;
      };
      // F5 once from a commit and once from a restore. Both must leave the
      // next page able to save, even while its clock is still behind.
      let current=saved;
      for(let i=0;i<2;i++){
        await reader.reload();
        const info=await boot(reader);
        assert.equal(info.initialSlotNonce,current.nonce);
        assert.notEqual(info.pageNonce,current.nonce);
        assert.equal(await reader.evaluate(()=>window.pbpVideoSession?.hydrated&&window.pbpVideoSession.track?.key),'yt:en');
        assert.match(await reader.locator('#rendered-view').innerText(),/First cue\./);
        const restored=await slot();
        assert.equal(restored.nonce,info.pageNonce,'the reloaded tab did not take over its transcript');
        assert(restored.ts>current.ts,'the transcript revision must advance under the slot lock');
        for(const field of ['videoTranscript','videoAiPunct','videoState','videoDescriptionMd','markdown','url','tabId','bookmarkUrl','account','tags','description'])
          assert.deepEqual(restored[field],saved[field],'reload changed '+field);
        current=restored;
      }
      const tabId=await reader.evaluate(async()=>(await chrome.tabs.getCurrent()).id);
      const [duplicate]=await Promise.all([ctx.waitForEvent('page'),worker.evaluate(id=>chrome.tabs.duplicate(id),tabId)]);
      try{
        const copy=await boot(duplicate);
        assert.equal(copy.initialSlotNonce,current.nonce);
        assert.notEqual(copy.pageNonce,current.nonce);
        assert.deepEqual(await slot(),current,'duplicate took over a newer transcript during boot');
        assert.equal(await commit(duplicate,true),false,'duplicate could overwrite a newer transcript');
        assert.deepEqual(await slot(),current);
        assert.equal(await commit(reader,true),true,'the reloaded page cannot save a track change');
        const changed=await slot();
        assert.match(changed.markdown,/Bonjour\./);
        assert.equal(changed.nonce,current.nonce);
        assert(changed.ts>current.ts);
      }finally{await duplicate.close();}
      await reader.reload();
      const switched=await boot(reader);
      assert.equal((await slot()).nonce,switched.pageNonce);
      assert.equal(await reader.evaluate(()=>window.pbpVideoSession?.hydrated&&window.pbpVideoSession.track?.key),'yt:fr');
      assert.match(await reader.locator('#rendered-view').innerText(),/Bonjour\./);
    }finally{await reader.close();await worker.evaluate(k=>chrome.storage.local.remove(k),key);}
    console.log('reader F5 retains the caption session and can save a track after a clock rollback, while a duplicate cannot take over a newer record');
  });
  // The handoff slot's account is the bookmark connection. A reader opening
  // on a slot of the current connection keeps its tags, description and
  // draft; a slot of any other connection (another service, or a Pinboard
  // user) is retired and rewritten to the current connection.
  async function readerHandoffAccountChecks(service){
    const account=(await worker.evaluate(()=>getCurrentBookmarkAuth())).account;
    assert(account&&account.length,'no current connection account');
    const slot=key=>worker.evaluate(async k=>(await chrome.storage.local.get(k))[k]||null,'md_preview_data_'+key);
    const url=origin+'/article-handoff-'+service;
    const open=async(key,slotAccount)=>{
      const ts=Date.now()-1000;
      await worker.evaluate(async([k,v])=>chrome.storage.local.set({[k]:v}),['md_preview_data_'+key,{markdown:'# Handoff article\n\nBody.',title:'Handoff article',url,baseUrl:url,sourceTabUrl:url,bookmarkUrl:url,account:slotAccount,tags:['handoff-tag'],description:'handoff note',bookmarkDraft:{summary:'draft summary'},sourceIncognito:false,source:'local',ts}]);
      const reader=await ctx.newPage();
      try{
        await reader.goto(pageUrl+'md-preview.html?k='+key);
        await until(async()=>(await slot(key))?.restore===true,'the '+key+' restore record');
        return await slot(key);
      }finally{await reader.close();await worker.evaluate(k=>chrome.storage.local.remove(k),'md_preview_data_'+key);}
    };
    const kept=await open('handoff-same',account);
    assert.equal(kept.account,account,service+': a matching slot lost its account');
    assert.deepEqual(kept.tags,['handoff-tag'],service+': the current connection\'s slot lost its tags');
    assert.equal(kept.description,'handoff note',service+': the current connection\'s slot lost its description');
    assert.deepEqual(kept.bookmarkDraft,{summary:'draft summary'},service+': the current connection\'s slot lost its draft');
    for(const [label,foreign] of [['another service',(service==='linkding'?'karakeep:https://karakeep.example/:user-7':'linkding:https://linkding.example/:conn-9')],['a Pinboard user','pinboard-user']]){
      assert.notEqual(foreign,account);
      const retired=await open('handoff-foreign',foreign);
      assert.equal(retired.account,account,service+': a slot of '+label+' was not rewritten to the current connection');
      assert.deepEqual(retired.tags,[],service+': a slot of '+label+' kept its tags');
      assert.equal(retired.description,'',service+': a slot of '+label+' kept its description');
      assert(!retired.bookmarkDraft,service+': a slot of '+label+' kept its draft');
    }
    console.log(service+' reader handoff: a slot of the current connection keeps its bookmark data; slots of another service or a Pinboard user are retired');
  }
  await block('reader handoff slot: linkding connection account',['linkding'],()=>readerHandoffAccountChecks('linkding'));
  await block('reader handoff slot: Karakeep connection account',['karakeep'],()=>readerHandoffAccountChecks('karakeep'));
  await block('linkding Description server semantics',['linkding'],async()=>{
  // linkding Description against the server's own v1.47 create and update
  // semantics (the mock above). /article-meta publishes a meta description,
  // so a create the server may scrape picks it up by itself.
  const descriptionUrl=origin+'/article-meta', emptyDescriptionUrl=origin+'/article-meta?empty', customDescriptionUrl=origin+'/article-meta?custom';
  const descriptionStart=requests.length;
  const descriptions=await worker.evaluate(async({origin,url,emptyUrl,customUrl})=>{
    const client=pbpCreateBookmarkServiceClient({service:'linkding',baseUrl:origin+'/linkding/',beforeRequest:async()=>({token:'fixture-key'})});
    const fields={url,title:'T',notes:'My note',tags:[]};
    const unknown=await client.save(fields);
    const empty=await client.save({...fields,url:emptyUrl,summary:''});
    const custom=await client.save({...fields,url:customUrl,summary:'Custom description'});
    const summaries=[];let existing=custom.bookmark;
    for(const summary of [undefined,'Custom description','Changed description','']){
      const result=await client.save({...fields,url:customUrl,summary},existing);summaries.push(result.bookmark.summary);existing=result.bookmark;
    }
    return {unknown:unknown.bookmark,empty:empty.bookmark,custom:custom.bookmark,summaries,post:pbpBookmarkAsPinboardPost(custom.bookmark)};
  },{origin,url:descriptionUrl,emptyUrl:emptyDescriptionUrl,customUrl:customDescriptionUrl});
  const descriptionCalls=requests.slice(descriptionStart), customPatch=['PATCH','bookmarks/'+descriptions.custom.id+'/',''];
  assert.deepEqual(descriptionCalls.map(r=>[r.method,r.path,r.query]),[['POST','bookmarks/',''],['POST','bookmarks/','?disable_scraping'],['POST','bookmarks/','?disable_scraping'],customPatch,customPatch,customPatch,customPatch]);
  assert(!Object.hasOwn(descriptionCalls[0].data,'description'),'an unknown Description was sent');
  assert.deepEqual(descriptionCalls.slice(1,3).map(r=>r.data.description),['','Custom description']);
  assert.deepEqual(descriptionCalls.slice(3).map(r=>Object.hasOwn(r.data,'description')),[false,false,true,true]);
  assert.equal(descriptionCalls[5].data.description,'Changed description');assert.equal(descriptionCalls[6].data.description,'');
  // Only the create that sent nothing reads back what linkding scraped.
  assert.deepEqual([descriptions.unknown.summary,descriptions.empty.summary,descriptions.custom.summary],['Server-scraped description','','Custom description']);
  assert.deepEqual(descriptions.summaries,['Custom description','Custom description','Changed description','']);
  assert.deepEqual([descriptions.post.description,descriptions.post.extended,descriptions.post.summary],['T','My note','Custom description']);
  for(const bookmark of [descriptions.unknown,descriptions.empty,descriptions.custom])records.linkding.delete(String(bookmark.id));
  console.log('linkding Description: known creates disable scraping, an unknown one is scraped; unchanged/changed/cleared PATCH and independent post projection passed');
  });
  await block('gateway probes',[],async()=>{
  const probes=await worker.evaluate(async origin=>{
    const out={};
    for(const service of ['linkding','karakeep'])for(const kind of ['redirect','challenge','basic','denied','plain','page','headers']){
      if(service==='karakeep'&&kind==='headers')continue;
      const client=pbpCreateBookmarkServiceClient({service,baseUrl:origin+'/probe/'+kind+'/',beforeRequest:async()=>({token:'probe',headers:[['X-Probe-Gateway','probe-value']]})});
      try{await client.verify();out[service+':'+kind]='ok';}catch(error){out[service+':'+kind]=error.code;}
    }
    return out;
  },origin);
  console.log('probe results:',JSON.stringify(probes));
  // A plain-text 401 is Karakeep's own token rejection, but never linkding's.
  assert.deepEqual(probes,{'linkding:redirect':'gateway_redirect','linkding:challenge':'gateway_challenge','linkding:basic':'gateway_basic','linkding:denied':'gateway_denied','linkding:plain':'gateway_denied','linkding:page':'not_api','linkding:headers':'ok',
    'karakeep:redirect':'gateway_redirect','karakeep:challenge':'gateway_challenge','karakeep:basic':'gateway_basic','karakeep:denied':'gateway_denied','karakeep:plain':'auth','karakeep:page':'not_api'});
  const probeWire=wire.filter(w=>w.path.startsWith('/probe/')||w.path.startsWith('/cdn-cgi/'));
  console.log('probe wire:',JSON.stringify(probeWire.map(w=>w.method+' '+w.path+(w.hasCookie?' cookie':''))));
  assert.equal(wire.filter(w=>w.method==='OPTIONS').length,0,'custom headers triggered a preflight');
  assert(!wire.some(w=>w.path.startsWith('/cdn-cgi/')),'redirect was followed');
  assert(wire.every(w=>!w.hasCookie),'a request carried cookies');
  console.log('gateway probes classified; no preflight; redirect not followed');
  });
  await block('settings Connect names the failure cause',[],async()=>{
  // A wrong address, a dropped connection and a server that never answers are
  // three different fixes, so Connect must not fold them into one message.
  const en=JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8'));
  // Shorten the worker's 20s request deadline for this block only.
  await worker.evaluate(()=>{self.__pbpRealTimeout=AbortSignal.timeout;AbortSignal.timeout=ms=>self.__pbpRealTimeout.call(AbortSignal,Math.min(ms,800));});
  try{
    for(const service of ['linkding','karakeep']){
      const options=await openOptions();
      await options.locator(`input[name="bookmark-service"][value="${service}"]`).check();
      await options.locator('#opt-'+service+'-token').fill('fixture-key');
      const shown=new Set();
      for(const [kind,key] of [['notfound','bookmarkErrNotApi'],['drop','bookmarkErrNetwork'],['hang','bookmarkErrTimeout']]){
        await options.locator('#opt-'+service+'-url').fill(origin+'/probe/'+kind+'/');
        await options.locator('#connect-'+service).click();
        const status=options.locator('#connect-'+service+'-status');
        await status.filter({hasText:en[key].message}).waitFor({timeout:10000}).catch(async error=>{console.error({service,kind,status:await status.textContent()});throw error;});
        const lnaState=kind==='drop'
          ? await options.evaluate(()=>navigator.permissions?.query({name:'local-network-access'}).then(p=>p.state,()=>null)??null)
          : null;
        const expected=kind==='drop'&&lnaState!=='granted'
          ? en[key].message+' '+en[lnaState==='denied'?'loopbackLnaDenied':'loopbackLnaCheck'].message
          : en[key].message;
        assert.equal((await status.textContent()).trim(),expected,service+' '+kind);
        assert(await options.locator('#connect-'+service+'-status.bad').count(),service+' '+kind+' status is not an error');
        assert.notEqual((await status.textContent()).trim(),en.bookmarkConnectFailed.message);
        shown.add((await status.textContent()).trim());
      }
      assert.equal(shown.size,3,service+' Connect folded different causes into one message');
      assert(!(await options.evaluate(async service=>{const c=await pbpReadBookmarkConnection();return c.service===service&&c.baseUrl.includes('/probe/');},service)),service+' a failed Connect was saved');
      await options.close();
    }
  }finally{await worker.evaluate(()=>{if(self.__pbpRealTimeout)AbortSignal.timeout=self.__pbpRealTimeout;});}
  console.log('settings Connect: wrong address, dropped connection and timeout each named');
  });
  await block('settings Disconnect',['linkding','karakeep'],async()=>{
  // Disconnect is the popup's Log out from the settings page: both credential
  // halves go, the chosen service and the queued saves stay, and Pinboard
  // (which has its own token field) gets no such button.
  const en=JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8'));
  const saved=await worker.evaluate(()=>chrome.storage.local.get(['bookmarkService','bookmarkServiceActive','karakeepToken','linkdingToken','offlineQueue']));
  try{
    for(const service of ['linkding','karakeep']){
      const options=await openOptions();
      await options.locator(`input[name="bookmark-service"][value="${service}"]`).check();
      const button=options.locator('#disconnect-'+service),status=options.locator('#connect-'+service+'-status');
      await button.waitFor({state:'visible',timeout:10000});
      const account=await options.evaluate(async service=>pbpBookmarkConnection({...await pbpReadSettingsWithSecrets(SETTINGS_DEFAULTS),bookmarkService:service}).account,service);
      assert(account,service+' has no connection to disconnect');
      const record={queueId:'disc-'+service,queuedAt:1,account,mode:'merge',url:origin+'/disconnect-'+service,title:'Waiting',notes:'',summary:'',tags:'',private:true,toread:false};
      await worker.evaluate(async item=>chrome.storage.local.set({offlineQueue:[item]}),record);
      await button.click();
      await options.locator('.confirm-popover').waitFor();
      assert.equal((await options.locator('.confirm-msg').textContent()).trim(),en.bookmarkDisconnectConfirm.message);
      await options.locator('.confirm-no').click();await options.locator('.confirm-popover').waitFor({state:'detached'});
      assert((await worker.evaluate(s=>chrome.storage.local.get(s+'Token'),service))[service+'Token'],'cancelling the confirm still removed the credential');
      // A failed credential write says so (not "check the URL and token"), paints
      // the error state and leaves the credential and the drafts alone.
      const draftKey='pbp-popup-draft:'+encodeURIComponent(account)+':normal:'+encodeURIComponent(origin+'/draft-'+service);
      // Both services are connected, so picking one switches to it.
      await until(async()=>(await worker.evaluate(()=>chrome.storage.local.get('bookmarkServiceActive'))).bookmarkServiceActive===service,'picking a connected service did not switch to it');
      await options.evaluate(()=>{window.__realDisconnect=pbpBookmarkDisconnect;window.pbpBookmarkDisconnect=async()=>({ok:false});});
      await button.click();await options.locator('.confirm-yes').click();
      await status.filter({hasText:en.bookmarkDisconnectFailed.message}).waitFor({timeout:10000});
      assert(await status.evaluate(el=>el.classList.contains('bad')&&!el.classList.contains('ok')),'a failed disconnect is not painted as an error');
      assert((await worker.evaluate(s=>chrome.storage.local.get(s+'Token'),service))[service+'Token'],'a failed disconnect still removed the credential');
      await options.locator('.confirm-popover').waitFor({state:'detached'});
      await options.evaluate(()=>{window.pbpBookmarkDisconnect=window.__realDisconnect;});
      // Like the popup's Log out, a disconnect drops this connection's saved popup drafts.
      await worker.evaluate(async key=>chrome.storage.session.set({[key]:{owner:'x',updatedAt:Date.now(),draft:{}}}),draftKey);
      await button.click();await options.locator('.confirm-yes').click();
      await status.filter({hasText:en.bookmarkDisconnected.message}).waitFor({timeout:10000});
      assert.equal((await worker.evaluate(s=>chrome.storage.local.get(s+'Token'),service))[service+'Token'],'','the credential envelope (token and gateway) was not emptied');
      assert.equal(await options.evaluate(async service=>pbpBookmarkConnection({...await pbpReadSettingsWithSecrets(SETTINGS_DEFAULTS),bookmarkService:service}).account,service),'');
      assert.equal(await options.locator('#opt-'+service+'-token').inputValue(),'');
      assert(await button.isHidden(),'Disconnect stayed after disconnecting');
      assert(!(await worker.evaluate(key=>chrome.storage.session.get(key).then(r=>key in r),draftKey)),'disconnecting left the connection\'s saved popup draft behind');
      assert(await status.evaluate(el=>el.classList.contains('ok')&&!el.classList.contains('bad')),'a successful disconnect is not painted as a success');
      assert.equal((await worker.evaluate(()=>chrome.storage.local.get('bookmarkServiceActive'))).bookmarkServiceActive,service,'disconnecting changed the chosen service');
      const queue=await worker.evaluate(()=>chrome.storage.local.get('offlineQueue').then(r=>r.offlineQueue||[]));
      assert.deepEqual(queue.map(item=>item.queueId),['disc-'+service],'the queued save of the disconnected connection was dropped');
      await until(async()=>(await options.locator('.connection-health-row').first().textContent()).includes(en.connectionNotConnected.message),'overview does not read Not connected');
      await worker.evaluate(saved=>chrome.storage.local.set({[saved.key]:saved.value}),{key:service+'Token',value:saved[service+'Token']});
      await options.close();
    }
    const options=await openOptions();
    await options.locator('input[name="bookmark-service"][value="pinboard"]').check();
    assert.equal(await options.locator('#disconnect-pinboard').count(),0);
    assert(await options.locator('#disconnect-linkding').isHidden()&&await options.locator('#disconnect-karakeep').isHidden(),'Pinboard shows a Disconnect button');
    // Pinboard has no verified token. Merely showing its form must leave
    // the private defaults hidden. Switch the device to test the layout.
    assert(await options.locator('#opt-private-default').evaluate(el=>el.closest('.pref-row').hidden));
    await worker.evaluate(()=>pbpSwitchBookmarkService('pinboard'));
    await options.waitForFunction(()=>!document.getElementById('opt-private-default').closest('.pref-row').hidden);
    for(const id of ['opt-private-default','opt-private-incognito'])assert(!(await options.locator('#'+id).evaluate(el=>el.closest('.pref-row').hidden)),'Pinboard hides '+id);
    await options.locator('input[name="bookmark-service"][value="karakeep"]').check();
    await options.waitForFunction(()=>document.getElementById('opt-private-default').closest('.pref-row').hidden);
    for(const id of ['opt-private-default','opt-private-incognito'])assert(await options.locator('#'+id).evaluate(el=>el.closest('.pref-row').hidden),'Karakeep still shows '+id);
    // The first visible row of a group carries no hairline, hidden rows above it or not.
    assert.equal(await options.locator('#opt-readlater-default').evaluate(el=>getComputedStyle(el.closest('.pref-row')).borderTopWidth),'0px','the first visible row under the heading draws a hairline');
    // Every visible settings row, on every panel and for every service: it draws the
    // hairline exactly when, skipping hidden rows above it, the nearest sibling is a
    // visible row. A heading, a parent-note hint or nothing above it means no line.
    const shownRows={};
    for(const service of ['pinboard','karakeep','linkding']){
      await options.locator('input[name="bookmark-service"][value="'+service+'"]').check();
      if(service==='pinboard')await worker.evaluate(()=>pbpSwitchBookmarkService('pinboard'));
      // waitForFunction treats a Promise as truthy before it settles. Await
      // the storage read on each attempt and capture the matching DOM together.
      let rows;
      await until(async()=>{
        rows=await options.evaluate(async service=>{
          if((await pbpReadBookmarkConnection()).service!==service ||
            document.getElementById('tab-tags').hidden!==(service!=='pinboard') ||
            document.getElementById('check-status-linkding-note').hidden!==(service!=='linkding'))return false;
          return [...document.querySelectorAll('.pref-row:not([hidden])')].map(row=>{
            let prev=row.previousElementSibling;
            while(prev&&prev.matches('.pref-row[hidden]'))prev=prev.previousElementSibling;
            return {at:row.id||row.querySelector('[id]')?.id||row.textContent.trim().replace(/\s+/g,' ').slice(0,48),want:prev&&prev.matches('.pref-row')?'1px':'0px',got:getComputedStyle(row).borderTopWidth};
          });
        },service);
        return rows;
      },service+' settings did not reflect the active connection');
      assert(rows.length>20,'the hairline scan found almost no settings rows');
      assert(rows.some(r=>r.want==='0px')&&rows.some(r=>r.want==='1px'),'the hairline scan covers only one case');
      for(const r of rows)assert.equal(r.got,r.want,service+': '+r.at+' hairline');
      shownRows[service]=new Set(rows.map(r=>r.at));
      assert.equal(shownRows[service].has('opt-show-badge'),service==='pinboard',service+': badge setting visibility');
    }
    // Pinboard is the service every row applies to: off Pinboard rows may hide, never the other way.
    for(const service of ['karakeep','linkding'])for(const at of shownRows[service])assert(shownRows.pinboard.has(at)||/linkding|karakeep/.test(at),'Pinboard hides '+at+' that '+service+' shows');
    await options.locator('input[name="bookmark-service"][value="pinboard"]').check();
    await options.close();
  }finally{
    await worker.evaluate(saved=>chrome.storage.local.set({bookmarkService:saved.bookmarkService,bookmarkServiceActive:saved.bookmarkServiceActive,karakeepToken:saved.karakeepToken,linkdingToken:saved.linkdingToken,offlineQueue:saved.offlineQueue||[]}),saved);
  }
  for(const lang of ['de','en','fr','ja','pl','ru','zh_CN','zh_HK','zh_TW']){
    const messages=JSON.parse(readFileSync(new URL('../_locales/'+lang+'/messages.json',import.meta.url),'utf8'));
    for(const key of ['bookmarkDisconnect','bookmarkDisconnectConfirm','bookmarkDisconnectDetail','bookmarkDisconnectDetailLinkding','bookmarkDisconnected','bookmarkDisconnectFailed','bgTabSetPinboardOnly'])assert(messages[key]?.message,lang+' lacks '+key);
  }
  console.log('settings Disconnect: credentials cleared, service and queue kept, Pinboard-only rows hidden off Pinboard');
  });
  await block('switch isolation across open surfaces',['karakeep','linkding'],async()=>{
    const active=await worker.evaluate(()=>getCurrentBookmarkAuth().then(({account})=>account));
    const saved=await worker.evaluate(()=>chrome.storage.local.get(['optShowSearch','optShowRecent','optShowQuickLinks','optShowQuickRow','pinboardToken','karakeepToken']));
    const flags={optShowSearch:false,optShowRecent:false,optShowQuickLinks:false,optShowQuickRow:false};
    const item=(queueId, account)=>({queueId,account,queuedAt:1,mode:'merge',url:origin+'/'+queueId,title:'Queued',notes:'',tags:'',private:true,toread:false});
    const ids=()=>worker.evaluate(()=>chrome.storage.local.get('offlineQueue').then(r=>r.offlineQueue.map(i=>i.queueId)));
    await worker.evaluate(values=>chrome.storage.local.set(values),{...flags,offlineQueue:[item('own',active),item('foreign','alice')]});
    try{
      const popup=await openOnTab();await settled(popup,'missing');
      assert(await popup.locator('.quick-actions .divider').isHidden(),'hidden self-hosted search left a divider');
      const clear=popup.locator('#offline-queue-clear');
      await clear.click();
      assert.match(await popup.locator('.confirm-msg').innerText(),/1/);
      const add=entry=>worker.evaluate(item=>mutateOfflineQueue({kind:'enqueue',item}),entry);
      await add(item('late',active));
      await popup.locator('.confirm-yes').click();
      await until(async()=>JSON.stringify(await ids())==='["foreign","late"]','confirmed clear took another connection or a later item');
      await popup.locator('.confirm-popover').waitFor({state:'detached'});
      await clear.click();await popup.locator('.confirm-alt').click();
      await popup.locator('.confirm-msg').filter({hasText:'all connections'}).waitFor();
      assert.deepEqual(await ids(),['foreign','late'],'all cleared before the second confirmation');
      await add(item('latest',active));
      await popup.locator('.confirm-popover:not(.is-closing) .confirm-yes').click();
      await until(async()=>JSON.stringify(await ids())==='["latest"]','all clear was not limited to its snapshot');
      assert.equal(await popup.evaluate(async()=> (await chrome.runtime.sendMessage({type:'clear_offline_queue'})).ok),false);
      assert.deepEqual(await ids(),['latest'],'unscoped legacy clear emptied the queue');

      // Change another credential while the server is holding the create.
      const before=requests.length;
      let release;holdLinkdingCreate=new Promise(resolve=>{release=resolve;});
      await watchSaved(popup);
      try{
        await popup.locator('#submit-btn').click();
        await until(()=>linkdingCreates(before).length===1,'the outgoing save');
        const epoch=await worker.evaluate(()=>_bookmarkAuthEpoch);
        await worker.evaluate(async()=>{
          await chrome.storage.local.set({pinboardToken:obfuscateKey('alice:fixture'),bookmarkConnectMark:{service:'karakeep',at:Date.now()}});
          await pbpReconcileBookmarkService();
        });
        assert.equal(await worker.evaluate(()=>_bookmarkAuthEpoch),epoch,'another credential cancelled this save');
      }finally{release();holdLinkdingCreate=null;}
      await until(()=>sawSaved(popup),'the popup reloaded or lost the save result');

      // A stale popup can confirm logout before its reload event arrives.
      // Even if the owner matches, the saved token must still match too.
      await popup.evaluate(()=>{
        settings.linkdingToken=pbpBookmarkCredentialSeal({...pbpBookmarkConnection(settings),token:'old-fixture'});
        const disconnect=window.pbpBookmarkDisconnect;
        window.pbpBookmarkDisconnect=async(...args)=>{
          const result=await disconnect(...args);
          window.logoutOk=result.ok;
          return result;
        };
      });
      await popup.locator('#logout-link').click();await popup.locator('.confirm-yes').click();
      await popup.waitForFunction(()=>window.logoutOk===false);
      assert.equal(await worker.evaluate(()=>pbpReadBookmarkConnection().then(c=>c.account)),active,'stale logout cleared the new token');
      await popup.close();

      // Two storage events for one switch arrive with the preview slot busy.
      await worker.evaluate(data=>chrome.storage.local.set({md_preview_data_switch:{...data,markdown:'# Fixture',source:'local',ts:Date.now()}}),
        {url:origin+'/article',title:'Switch',account:active,tags:['old'],description:'old'});
      const reader=await ctx.newPage();await reader.goto(pageUrl+'md-preview.html?k=switch');
      await reader.locator('#reader-bookmark-edit[aria-busy="false"]').click();
      await reader.locator('#reader-bookmark-editor:popover-open').waitFor();
      await reader.evaluate(()=>{
        window.seenOwners=[];window.slotAttempts=0;
        document.addEventListener('pbp:bookmark-account-changed',e=>window.seenOwners.push(e.detail.account));
        const real=window.pbpWithPreviewSlotLock;
        const wait=new Promise(resolve=>{window.releaseSlot=resolve;});
        window.pbpWithPreviewSlotLock=async(key,work)=>{window.slotAttempts++;await wait;return real(key,work);};
      });
      try{
        await worker.evaluate(()=>pbpSwitchBookmarkService('karakeep'));
        await reader.waitForFunction(()=>window.slotAttempts>0);
        const prior=await reader.evaluate(()=>window.slotAttempts);
        await worker.evaluate(()=>chrome.storage.local.set({bookmarkConnectMark:{service:'karakeep',at:Date.now()}}));
        await reader.waitForFunction(n=>window.slotAttempts>n,prior);
      }finally{await reader.evaluate(()=>window.releaseSlot());}
      const kara=await worker.evaluate(()=>pbpReadBookmarkConnection().then(c=>c.account));
      await reader.waitForFunction(account=>window.seenOwners.at(-1)===account,kara);
      await reader.locator('#reader-bookmark-editor:popover-open').waitFor({state:'hidden'});
      const slot=()=>worker.evaluate(()=>chrome.storage.local.get('md_preview_data_switch').then(r=>r.md_preview_data_switch));
      const row=await slot();
      assert.deepEqual([row.account,row.tags,row.description,row.bookmarkDraft],[kara,[],'',null]);
      await reader.evaluate(()=>{
        const real=chrome.storage.local.set;
        chrome.storage.local.set=async row=>{
          if(row.md_preview_data_switch)throw new Error('fixture slot write failure');
          return real.call(chrome.storage.local,row);
        };
      });
      await worker.evaluate(()=>pbpSwitchBookmarkService('linkding'));
      await reader.waitForFunction(account=>window.seenOwners.at(-1)===account,active);
      assert.equal((await slot()).account,kara,'the failed slot write unexpectedly succeeded');
      // A later restore has made the current account usable again. An unrelated
      // credential change may retry the failed write, but must not reset edits.
      await worker.evaluate(row=>chrome.storage.local.set({md_preview_data_switch:row}),{...row,account:active});
      await reader.locator('#reader-bookmark-edit[aria-busy="false"]').click();
      const title=reader.locator('#reader-bookmark-title');
      await title.fill('Keep this edit');
      const prior=await reader.evaluate(()=>window.slotAttempts);
      await worker.evaluate(()=>chrome.storage.local.set({pinboardToken:obfuscateKey('alice:other')}));
      await reader.waitForFunction(n=>window.slotAttempts>n,prior);
      await reader.evaluate(()=>pbpWithPreviewSlotLock('md_preview_data_switch',()=>{}));
      const keptEdit=[await title.isVisible(),await title.inputValue()];
      await reader.close();

      // Hold boot just after the restore record releases its lock. Switch in
      // the gap before the first rendered event, while the editor is unmounted.
      await worker.evaluate(row=>chrome.storage.local.set({md_preview_data_switch:row}),
        {url:origin+'/article',title:'Boot',account:active,markdown:'# Boot',source:'local',ts:Date.now()});
      const boot=await ctx.newPage();
      await boot.addInitScript(()=>{
        const request=navigator.locks.request.bind(navigator.locks);
        navigator.locks.request=async(name,...args)=>{
          const value=await request(name,...args);
          if(name==='pbp-preview-slot:md_preview_data_switch'&&!window.resumeBoot)
            await new Promise(resolve=>{window.resumeBoot=resolve;});
          return value;
        };
        document.addEventListener('pbp:rendered',event=>{window.bootAccount=event.detail.bookmarkAccount;});
      });
      await boot.goto(pageUrl+'md-preview.html?k=switch');
      await boot.waitForFunction(()=>!!window.resumeBoot);
      await worker.evaluate(()=>pbpSwitchBookmarkService('karakeep'));
      await until(async()=>(await slot()).account===kara,'the switch before first render');
      await boot.evaluate(()=>window.resumeBoot());
      await boot.waitForFunction(account=>window.bootAccount===account,kara);
      const mounted=await boot.locator('#reader-bookmark-section, #reader-bookmark-footer').count();
      await boot.close();
      await worker.evaluate(()=>pbpSwitchBookmarkService('linkding'));
      assert.deepEqual({mounted,keptEdit},{mounted:2,keptEdit:[true,'Keep this edit']},'reader identity changes during boot and slot recovery');

      // A connection arrives while its form is open; the device is still on linkding.
      await worker.evaluate(()=>chrome.storage.local.remove('karakeepToken'));
      const options=await openOptions();
      await options.locator('input[name="bookmark-service"][value="karakeep"]').check();
      await options.locator('#bookmark-service-note').waitFor();
      const draft=a=>'pbp-popup-draft:'+encodeURIComponent(a)+':normal:'+encodeURIComponent(origin+'/article');
      await worker.evaluate(async({token,drafts})=>{
        await chrome.storage.session.set(drafts);
        await chrome.storage.local.set({karakeepToken:token});
      },{token:saved.karakeepToken,drafts:{[draft(kara)]:{owner:kara},[draft(active)]:{owner:active}}});
      await options.locator('#disconnect-karakeep').click();await options.locator('.confirm-yes').click();
      await options.locator('#connect-karakeep-status.ok').waitFor();
      const result=await worker.evaluate(async keys=>[ (await pbpReadBookmarkConnection()).account,Object.keys(await chrome.storage.session.get(keys)) ],[draft(kara),draft(active)]);
      assert.deepEqual(result,[active,[draft(active)]],'disconnect failed to isolate an inactive draft owner');
      await options.close();
    }finally{
      await worker.evaluate(async({saved,flags})=>{
        await chrome.storage.local.remove(['md_preview_data_switch','pinboardToken',...Object.keys(flags)]);
        await chrome.storage.local.set({...saved,offlineQueue:[]});
      },{saved,flags});
    }
    console.log('switch isolation: snapshot clears, in-flight save, overlapping reader updates, inactive drafts and divider');
  });
  await block('settings switch only after connecting',['linkding'],async()=>{
  // The service radios open a service's connection form; this device saves to
  // a service only once it is connected here. linkding is connected and in
  // use; Karakeep has no credential and Pinboard no token for this block.
  const en=JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8'));
  const fill=(key,values)=>Object.entries(values).reduce((text,[name,value])=>text.replaceAll('$'+name+'$',value),en[key].message);
  const saved=await worker.evaluate(()=>chrome.storage.local.get(['bookmarkService','bookmarkServiceActive','karakeepToken','karakeepUrl','pinboardToken','pinboardTokenVerified']));
  await worker.evaluate(async()=>{await chrome.storage.local.remove(['karakeepToken','pinboardToken','pinboardTokenVerified']);});
  // "Nothing switched" is asserted only after everything that could switch
  // has finished: this page's pending autosave is flushed, and a reconcile
  // run here queues behind any the storage events started (same rules).
  const settled=async page=>{if(page&&!page.isClosed())await page.evaluate(()=>window.pbpOptionsFlushAutoSave());await worker.evaluate(()=>pbpReconcileBookmarkService());};
  // Every reader of this device's service, read the way each surface reads it.
  const readers=async()=>{
    const popup=await ctx.newPage();await popup.goto(pageUrl+'popup.html');
    // `settings` starts as {} and is replaced by the full read (which always carries bookmarkService).
    await popup.waitForFunction(()=>typeof settings==='object'&&settings&&settings.bookmarkService!==undefined&&document.documentElement.dataset.bookmarkService);
    const popupService=await popup.evaluate(()=>[pbpBookmarkServiceId(settings),document.documentElement.dataset.bookmarkService]);
    await popup.close();
    const worker_=await worker.evaluate(async()=>[pbpBookmarkServiceId(await loadSettings()),(await pbpReadBookmarkConnection()).service]);
    // The reader binds its bookmark bar to the connection it reads: a handoff
    // without an account is rewritten with it, so the stored account names the service.
    await worker.evaluate(async url=>chrome.storage.local.set({md_preview_data_g28:{markdown:'# G28\n\nSynthetic.',title:'G28',url,baseUrl:url,account:'',tags:[],description:'',source:'local',ts:Date.now()}}),origin+'/article-g28');
    const reader=await ctx.newPage();await reader.goto(pageUrl+'md-preview.html?k=g28');
    let readerAccount='';
    await until(async()=>(readerAccount=(await worker.evaluate(()=>chrome.storage.local.get('md_preview_data_g28'))).md_preview_data_g28?.account||''),'the reader did not bind a bookmark connection');
    await reader.close();
    await worker.evaluate(()=>chrome.storage.local.remove('md_preview_data_g28'));
    return [...popupService,...worker_,readerAccount.split(':')[0]];
  };
  // Offline replay delivers a queued save of this device's connection to it.
  const replays=async()=>{
    const account=(await worker.evaluate(()=>pbpReadBookmarkConnection())).account;
    const url=origin+'/article-g28-queued';
    await worker.evaluate(item=>chrome.storage.local.set({offlineQueue:[item]}),{queueId:'g28-replay',queuedAt:1,account,mode:'merge',url,title:'Queued G28',notes:'',summary:'',tags:'g28',private:true,toread:false});
    const before=requests.length;
    const outcome=await worker.evaluate(()=>retryOfflineItem('g28-replay'));
    const sent=requests.slice(before).filter(r=>r.method==='POST'&&r.data?.url===url).map(r=>r.service);
    const row=[...records.linkding.values()].find(b=>b.url===url);if(row)records.linkding.delete(String(row.id));
    await worker.evaluate(()=>chrome.storage.local.set({offlineQueue:[]}));
    return {ok:outcome?.ok===true,sent};
  };
  const stored=()=>worker.evaluate(()=>chrome.storage.local.get(['bookmarkService','bookmarkServiceActive']));
  const mark=()=>worker.evaluate(()=>chrome.storage.local.get('bookmarkConnectMark'));
  const options=await openOptions();
  const note=options.locator('#bookmark-service-note');
  try{
    await options.locator('input[name="bookmark-service"][value="linkding"]:checked').waitFor();
    assert(await note.isHidden(),'a note shows while the page shows the service in use');
    // Picking Karakeep shows its form and says where bookmarks still go; nothing switches.
    await options.locator('input[name="bookmark-service"][value="karakeep"]').check();
    assert(await options.locator('#bookmark-karakeep-fields').isVisible(),'the Karakeep connection form is not shown');
    await note.filter({hasText:fill('bookmarkServicePending',{ACTIVE:'linkding',SERVICE:'Karakeep'})}).waitFor({timeout:5000});
    await settled(options);
    assert.deepEqual(await stored(),{bookmarkService:'linkding',bookmarkServiceActive:'linkding'},'picking an unconnected service changed the service');
    assert.equal(await options.locator('#check-status-linkding-note').evaluate(el=>el.hidden),false,'viewing Karakeep hid active linkding settings');
    assert.deepEqual(await readers(),['linkding','linkding','linkding','linkding','linkding'],'a reader left linkding before Karakeep connected');
    // A failed Connect leaves everything where it was.
    const markBefore=(await mark()).bookmarkConnectMark;
    await options.locator('#opt-karakeep-url').fill(origin+'/probe/notfound/');
    await options.locator('#opt-karakeep-token').fill('fixture-key');
    await options.locator('#connect-karakeep').click();
    await options.locator('#connect-karakeep-status.bad').waitFor({timeout:10000});
    assert.deepEqual(await stored(),{bookmarkService:'linkding',bookmarkServiceActive:'linkding'},'a failed Connect switched the service');
    assert.deepEqual((await mark()).bookmarkConnectMark,markBefore,'a failed Connect wrote the connect marker');
    // A successful Connect switches, and the note goes.
    await options.locator('#opt-karakeep-url').fill(origin+'/karakeep/');
    await options.locator('#connect-karakeep').click();
    await options.locator('#connect-karakeep-status').filter({hasText:en.bookmarkConnected.message}).waitFor({timeout:10000});
    await until(async()=>JSON.stringify(await stored())===JSON.stringify({bookmarkService:'karakeep',bookmarkServiceActive:'karakeep'}),'a successful Connect did not switch to Karakeep');
    await note.waitFor({state:'hidden',timeout:5000});
    assert.deepEqual(await readers(),['karakeep','karakeep','karakeep','karakeep','karakeep'],'a reader did not follow the Connect');
    assert.equal(await options.locator('#check-status-linkding-note').evaluate(el=>el.hidden),true);
    // The marker is non-secret, local-only, and changes on every success, even when Connect stores the same address and token.
    const first=(await mark()).bookmarkConnectMark;
    assert.deepEqual(Object.keys(first||{}).sort(),['at','service'],'the connect marker has other content');
    assert.equal(first.service,'karakeep');
    assert.ok(Number.isSafeInteger(first.at)&&first.at>0,'invalid connect marker time');
    assert(!JSON.stringify(first).includes('fixture-key')&&!JSON.stringify(first).includes(origin),'the connect marker carries a token or address');
    assert.equal((await worker.evaluate(()=>chrome.storage.sync.get('bookmarkConnectMark'))).bookmarkConnectMark,undefined,'the connect marker reached sync');
    await new Promise(resolve=>setTimeout(resolve,5));
    await options.locator('#connect-karakeep').click();
    // Readers react to a changed marker, even if the clock stepped back.
    await until(async()=>{
      const next=(await mark()).bookmarkConnectMark;
      return next?.service===first.service&&Number.isSafeInteger(next.at)&&next.at>0&&next.at!==first.at;
    },'a repeated Connect with the same values did not refresh the marker');
    // Hold the successful local response after the write. A second context
    // can already switch back while the first page is still awaiting its pick.
    await options.evaluate(()=>{
      const original=window.pbpSwitchBookmarkService;
      window.pbpSwitchBookmarkService=async (...args)=>{
        window.pbpSwitchBookmarkService=original;
        const saved=await original(...args);
        await new Promise(resolve=>{window.__qaReleaseRadioPick=resolve;});
        return saved;
      };
    });
    await options.locator('input[name="bookmark-service"][value="linkding"]').check();
    await options.waitForFunction(()=>typeof window.__qaReleaseRadioPick==='function');
    assert.equal((await stored()).bookmarkServiceActive,'linkding','picking a connected service did not switch to it');
    // The radios follow both that overlapping switch and a later one.
    const checkedNow=()=>options.evaluate(()=>document.querySelector('input[name="bookmark-service"]:checked')?.value);
    for(const service of ['karakeep','linkding']){
      assert.equal((await worker.evaluate(service=>pbpSwitchBookmarkService(service),service)).ok,true);
      if(service==='karakeep')await options.evaluate(()=>window.__qaReleaseRadioPick());
      await until(async()=>await checkedNow()===service&&await options.locator('#bookmark-'+service+'-fields').isVisible(),'the radios did not follow '+service+' switched elsewhere');
      await note.waitFor({state:'hidden',timeout:5000});
      assert(await options.locator('#bookmark-service-chosen-actions').isHidden(),'an action shows for the service in use');
    }
    // Pinboard without a token: its form, a note, no switch.
    await options.locator('input[name="bookmark-service"][value="pinboard"]').check();
    await note.filter({hasText:fill('bookmarkServicePendingPinboard',{ACTIVE:'linkding'})}).waitFor({timeout:5000});
    await settled(options);
    assert.equal((await stored()).bookmarkServiceActive,'linkding','picking Pinboard without a token switched to it');
    // The form in view becomes connected outside this page (a login in the
    // popup, another tab): the note says it is connected but unused, and its
    // button switches to exactly that service.
    const pinboardLogin='g28page:0123456789ABCDEF0123';
    await worker.evaluate(async token=>chrome.storage.local.set({pinboardToken:obfuscateKey(token),...await pbpPinboardVerifiedPatch(token)}),pinboardLogin);
    await note.filter({hasText:fill('bookmarkServiceConnectedNotActive',{SERVICE:'Pinboard',ACTIVE:'linkding'})}).waitFor({timeout:5000});
    const useViewed=options.locator('#bookmark-service-connect-chosen');
    assert(await useViewed.isVisible(),'no button to use the connected service in view');
    assert.equal((await useViewed.textContent()).trim(),fill('bookmarkServiceUseViewed',{SERVICE:'Pinboard'}));
    assert.equal(await useViewed.getAttribute('data-service'),'pinboard','the button points at another service than the one in view');
    await settled(options);
    assert.equal((await stored()).bookmarkServiceActive,'linkding','a login elsewhere switched without the button');
    await useViewed.click();
    await until(async()=>JSON.stringify(await stored())===JSON.stringify({bookmarkService:'pinboard',bookmarkServiceActive:'pinboard'}),'the button did not switch to the connected service in view');
    await note.waitFor({state:'hidden',timeout:5000});
    assert(await options.locator('#bookmark-service-chosen-actions').isHidden(),'the button stays after the switch');
    // Back to linkding without a Pinboard login, for the Test connection steps below.
    await options.locator('input[name="bookmark-service"][value="linkding"]').check();
    await until(async()=>(await stored()).bookmarkServiceActive==='linkding','picking linkding did not switch back');
    await worker.evaluate(()=>chrome.storage.local.remove(['pinboardToken','pinboardTokenVerified']));
    await options.locator('#opt-pinboard-token').evaluate(node=>{node.value='';});
    await options.locator('input[name="bookmark-service"][value="pinboard"]').check();
    await note.filter({hasText:fill('bookmarkServicePendingPinboard',{ACTIVE:'linkding'})}).waitFor({timeout:5000});
    await settled(options);
    assert.equal((await stored()).bookmarkServiceActive,'linkding','picking Pinboard again without a token switched to it');
    // Pinboard's login is Test connection (nothing leaves the browser: the
    // check is answered here). A rejected or unreachable token, autosaved as
    // typed, switches nothing; one that passes switches and is recorded.
    const pinToken='g28user:0123456789ABCDEF0123';
    const pinboardCheck=/^https:\/\/api\.pinboard\.in\/v1\/user\/api_token\//;
    let answer='reject';
    const handler=route=>answer==='ok'?route.fulfill({status:200,contentType:'application/json',body:'{"result":"0123456789ABCDEF0123"}'})
      :answer==='reject'?route.fulfill({status:401,contentType:'text/plain',body:'401 Forbidden'}):route.abort('internetdisconnected');
    await ctx.route(pinboardCheck,handler);
    try{
      await options.locator('#opt-pinboard-token').fill(pinToken);
      for(const kind of ['reject','network']){
        answer=kind;
        await options.locator('#test-pinboard-token').click();
        await options.locator('#test-pinboard-status.bad').waitFor({timeout:10000});
        await settled(options);
        assert.equal((await stored()).bookmarkServiceActive,'linkding','a Pinboard token that failed Test connection ('+kind+') switched to it');
        assert(!(await worker.evaluate(()=>chrome.storage.local.get('pinboardTokenVerified'))).pinboardTokenVerified,'a failed test ('+kind+') was recorded as a login');
        await options.locator('#test-pinboard-status').evaluate(node=>node.classList.remove('bad'));
      }
      answer='ok';
      await options.locator('#test-pinboard-token').click();
      await until(async()=>JSON.stringify(await stored())===JSON.stringify({bookmarkService:'pinboard',bookmarkServiceActive:'pinboard'}),'a Pinboard token that passed Test connection did not switch to it');
      assert((await worker.evaluate(()=>chrome.storage.local.get('pinboardTokenVerified'))).pinboardTokenVerified,'the tested token was not recorded');
      await note.waitFor({state:'hidden',timeout:5000});
      // Back to linkding (connected): picking it is the switch.
      await options.locator('input[name="bookmark-service"][value="linkding"]').check();
      await until(async()=>(await stored()).bookmarkServiceActive==='linkding','picking linkding again did not switch back');
    }finally{await ctx.unroute(pinboardCheck,handler);}
    await options.close();
    // A chosen service this device is not connected to (an older release left
    // it, or Chrome Sync carried it): Settings says so and leads to its form.
    await worker.evaluate(async()=>{await chrome.storage.local.remove('karakeepToken');await chrome.storage.local.set({bookmarkService:'karakeep'});});
    await settled();
    assert.deepEqual(await stored(),{bookmarkService:'karakeep',bookmarkServiceActive:'linkding'},'an unconnected chosen service switched this device');
    // Chosen and used differ now: every consumer still uses this device's service.
    assert.deepEqual(await readers(),['linkding','linkding','linkding','linkding','linkding'],'a reader followed the chosen service instead of this device\'s');
    assert.deepEqual(await replays(),{ok:true,sent:['linkding']},'offline replay did not deliver to this device\'s service');
    const again=await openOptions();
    const note2=again.locator('#bookmark-service-note');
    await note2.filter({hasText:fill('bookmarkServiceChosenNotConnected',{SERVICE:'Karakeep',ACTIVE:'linkding'})}).waitFor({timeout:5000});
    const go=again.locator('#bookmark-service-connect-chosen');
    assert.equal((await go.textContent()).trim(),fill('bookmarkServiceConnectChosen',{SERVICE:'Karakeep'}));
    await go.click();
    assert(await again.locator('input[name="bookmark-service"][value="karakeep"]').isChecked()&&await again.locator('#bookmark-karakeep-fields').isVisible(),'the button did not open the Karakeep form');
    await note2.filter({hasText:fill('bookmarkServicePending',{ACTIVE:'linkding',SERVICE:'Karakeep'})}).waitFor({timeout:5000});
    // A backup that chooses Karakeep: the preview and the result say it stays on linkding.
    await worker.evaluate(()=>chrome.storage.local.set({bookmarkService:'linkding'}));
    await again.locator('#tab-storage').click();
    const backup={_schemaVersion:3,_backup:{createdAt:'2026-10-01T00:00:00.000Z',extensionVersion:'2.0.0',source:'manual'},bookmarkService:'karakeep',optBlockquote:true};
    await again.locator('#import-settings-file').setInputFiles({name:'backup.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(backup))});
    const kept=fill('backupBookmarkServiceNotConnected',{SERVICE:'Karakeep',ACTIVE:'linkding'});
    await again.locator('#backup-preview-warning').filter({hasText:kept}).waitFor({timeout:5000});
    const reloaded=again.waitForEvent('load');
    await again.locator('#backup-import-apply').click();
    await reloaded;
    await again.locator('#import-status').filter({hasText:kept}).waitFor({timeout:10000});
    assert.deepEqual(await stored(),{bookmarkService:'linkding',bookmarkServiceActive:'linkding'},'the backup switched to an unconnected service');
    assert.equal((await worker.evaluate(()=>loadSettings())).optBlockquote,true,'the rest of the backup was not applied');
    await again.close();
  }finally{
    if(!options.isClosed())await options.close();
    await worker.evaluate(async saved=>{await chrome.storage.local.remove(['karakeepToken','pinboardToken','pinboardTokenVerified']);await chrome.storage.local.set(saved);},saved);
  }
  console.log('settings: the service switches on Connect or between connected services only; notes for an unconnected pick, chosen service and backup');
  });
  await block('settings tag panel follows the service',['linkding','karakeep'],async()=>{
  // The Tags panel opened by a deep link while linkding is chosen explains it
  // is Pinboard-only. Choosing Pinboard on the General tab (connected: it has
  // a token) switches the service; that storage change must reload the panel with the
  // Pinboard account's tags (a synthetic token and a fresh owned tag cache,
  // so nothing leaves the browser), and choosing linkding again must clear
  // them. Before, the panel stayed on "add your Pinboard token" until reload.
  const before=await worker.evaluate(()=>chrome.storage.local.get(['bookmarkService','bookmarkServiceActive','pinboardToken','pinboardTokenVerified']));
  // The token counts as this device's Pinboard login (as after Test connection).
  await worker.evaluate(async()=>{await chrome.storage.local.set({bookmarkService:'linkding',bookmarkServiceActive:'linkding',pinboardToken:obfuscateKey('tagfixture:0123456789ABCDEF0123'),...await pbpPinboardVerifiedPatch('tagfixture:0123456789ABCDEF0123'),
    cached_user_tags:{account:'tagfixture',counts:{reading:3,qa:2},timestamp:Date.now()}});});
  const en=JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8'));
  const overview=en.tagGovOverview.message.replace('$TAGS$','2').replace('$USES$','5');
  const options=await openOptions('#tags');
  const stats=options.locator('#tag-gov-stats');
  const state=()=>options.evaluate(()=>document.getElementById('panel-tags').dataset.tagGovState||'');
  try{
    const panelNow=async()=>JSON.stringify({state:await state(),stats:(await stats.textContent()).trim(),service:await options.evaluate(()=>document.querySelector('input[name="bookmark-service"]:checked')?.value||'')});
    await until(async()=>(await state())==='pinboard-only'&&(await stats.textContent()).trim()===en.tagGovPinboardOnly.message,'deep-linked Tags panel explains linkding is not supported').catch(async e=>{throw new Error(e.message+' '+await panelNow());});
    // Keyboard on the tab strip while the Tags tab is hidden (linkding): the
    // deep link activated the hidden tab, yet one visible tab must stay
    // reachable by Tab, and the arrow keys must step over the hidden one.
    {
      const tabState=()=>options.evaluate(()=>({tabbable:[...document.querySelectorAll('.tab-btn')].filter(b=>!b.hidden&&b.tabIndex===0).map(b=>b.id),tagsHidden:document.getElementById('tab-tags').hidden}));
      const st=await tabState();
      assert.equal(st.tagsHidden,true,'Tags tab is hidden while linkding is chosen');
      assert.equal(st.tabbable.length,1,'exactly one visible tab is reachable by Tab after the hidden Tags tab was activated: '+JSON.stringify(st));
      await options.locator('#tab-markdown').click();
      await options.locator('#tab-markdown').focus();
      await options.keyboard.press('ArrowDown');
      assert.equal(await options.evaluate(()=>document.activeElement?.id),'tab-archive','ArrowDown steps over the hidden Tags tab');
      assert(await options.locator('#panel-archive').evaluate(el=>el.classList.contains('active')),'the Archive panel is active');
      await options.keyboard.press('ArrowUp');
      assert.equal(await options.evaluate(()=>document.activeElement?.id),'tab-markdown','ArrowUp steps back over the hidden Tags tab');
      await gotoOptions(options,'#tags');
      await until(async()=>(await state())==='pinboard-only','deep link reopened');
    }
    await options.locator('#tab-general').click();
    await options.locator('input[name="bookmark-service"][value="pinboard"]').check();
    await until(()=>worker.evaluate(async()=>(await chrome.storage.local.get('bookmarkServiceActive')).bookmarkServiceActive==='pinboard'),'Pinboard (connected) switched to');
    await options.locator('#tab-tags').click();
    await until(async()=>(await stats.textContent()).trim()===overview,'Tags panel reloaded with the Pinboard tags after the service change; stats: '+await stats.textContent());
    assert.equal(await state(),'ready','a loaded panel still carries a no-auth state');
    assert(await options.locator('#tag-gov-need-token').isHidden(),'the Pinboard token prompt stays after the tags loaded');
    assert(await options.locator('#tag-gov-refresh').isEnabled(),'refresh stays disabled after the Pinboard tags loaded');
    await options.locator('#tab-general').click();
    await options.locator('input[name="bookmark-service"][value="linkding"]').check();
    await until(()=>worker.evaluate(async()=>(await chrome.storage.local.get('bookmarkServiceActive')).bookmarkServiceActive==='linkding'),'linkding (connected) switched to');
    await until(async()=>(await state())==='pinboard-only'&&(await stats.textContent()).trim()===en.tagGovPinboardOnly.message,'Tags panel cleared the Pinboard tags after switching to linkding; stats: '+await stats.textContent());
    // The same changes made elsewhere (another tab, or another device through
    // settings sync) reach this page only as storage events: its radios keep
    // the old choice, so the explanation must follow the stored service.
    await options.locator('#tab-general').click();
    await options.locator('input[name="bookmark-service"][value="pinboard"]').check();
    await until(()=>worker.evaluate(async()=>(await chrome.storage.local.get('bookmarkServiceActive')).bookmarkServiceActive==='pinboard'),'Pinboard switched to again');
    await options.locator('#tab-tags').click();
    await until(async()=>(await stats.textContent()).trim()===overview,'Tags panel reloaded the Pinboard tags again');
    const elsewhere=async(patch,want,label)=>{
      // Another tab switching the service writes the choice and this device's service together.
      await worker.evaluate(async patch=>{if(patch.removeToken)await chrome.storage.local.remove('pinboardToken');if(patch.service)await chrome.storage.local.set({bookmarkService:patch.service,bookmarkServiceActive:patch.service});},patch);
      const wantText=want==='pinboard-only'?en.tagGovPinboardOnly.message:en.tagGovNeedToken.message;
      await until(async()=>(await state())===want&&(await stats.textContent()).trim()===wantText,label).catch(async e=>{throw new Error(e.message+' '+await panelNow());});
      assert.equal(await options.evaluate(()=>!document.getElementById('tag-gov-need-token').hidden),want==='no-token',label+': token prompt shown');
    };
    await elsewhere({service:'linkding'},'pinboard-only','linkding chosen elsewhere while this page still showed Pinboard selected');
    // The radios showed the service in use, so they follow it too.
    await until(async()=>await options.evaluate(()=>document.querySelector('input[name="bookmark-service"]:checked')?.value)==='linkding','the page radios did not follow the service switched elsewhere');
    await elsewhere({removeToken:true},'pinboard-only','Pinboard token removed elsewhere under linkding');
    await elsewhere({service:'pinboard'},'no-token','Pinboard chosen elsewhere without a token');
    // Tags was active while hidden, so General took the Tab stop; with Tags back the strip needs exactly one stop again.
    {
      const stops=await options.evaluate(()=>[...document.querySelectorAll('.tab-btn')].filter(b=>b.tabIndex===0).map(b=>b.id));
      assert.equal(stops.length,1,'exactly one tab button is a Tab stop after the active Tags tab came back: '+JSON.stringify(stops));
      assert.equal(stops[0],'tab-tags','the active, visible Tags tab holds the Tab stop');
    }
    await options.locator('#tab-general').click();
    await options.locator('input[name="bookmark-service"][value="karakeep"]').check();
    await until(()=>worker.evaluate(async()=>(await chrome.storage.local.get('bookmarkServiceActive')).bookmarkServiceActive==='karakeep'),'Karakeep (connected) switched to');
    await elsewhere({service:'pinboard'},'no-token','Pinboard chosen elsewhere while this page shows Karakeep selected');
  }finally{
    await options.close();
    await worker.evaluate(async before=>{await chrome.storage.local.remove(['cached_user_tags','pinboardToken','pinboardTokenVerified','bookmarkService','bookmarkServiceActive']);await chrome.storage.local.set(before);},before);
  }
  // With settings sync on, the chosen bookmarkService is routed to
  // chrome.storage.sync (the Pinboard token stays local while syncApiKeys is
  // off), so another device's choice lands in the sync area. This device
  // follows it only to a service it is connected to; the panel follows this
  // device's service, and a local bookmarkService write is not the choice now.
  const beforeSync=await worker.evaluate(async()=>({local:await chrome.storage.local.get(['optSyncEnabled','bookmarkService','bookmarkServiceActive','pinboardToken','pinboardTokenVerified']),sync:await chrome.storage.sync.get(['bookmarkService','syncApiKeys','linkdingUrl'])}));
  await worker.evaluate(async()=>{
    await chrome.storage.sync.set({syncApiKeys:false,bookmarkService:'pinboard'});
    await chrome.storage.local.set({optSyncEnabled:true,bookmarkService:'pinboard',bookmarkServiceActive:'pinboard',pinboardToken:obfuscateKey('tagfixture:0123456789ABCDEF0123'),
      ...await pbpPinboardVerifiedPatch('tagfixture:0123456789ABCDEF0123'),cached_user_tags:{account:'tagfixture',counts:{reading:3,qa:2},timestamp:Date.now()}});
  });
  const synced=await openOptions('#tags');
  const syncedNow=()=>synced.evaluate(()=>({state:document.getElementById('panel-tags').dataset.tagGovState||'',stats:document.getElementById('tag-gov-stats').textContent.trim()}));
  const syncedUntil=(want,label)=>until(async()=>{const r=await syncedNow();return r.state===want.state&&r.stats===want.stats;},label).catch(async e=>{throw new Error(e.message+' '+JSON.stringify(await syncedNow()));});
  const pinboardOnly={state:'pinboard-only',stats:en.tagGovPinboardOnly.message};
  const deviceService=()=>worker.evaluate(async()=>(await pbpReadBookmarkServiceState()));
  try{
    await syncedUntil({state:'ready',stats:overview},'settings sync on: Pinboard tags for this device\'s Pinboard');
    // linkding chosen on another device; its address is not in sync, so this device is not connected to it.
    await worker.evaluate(()=>chrome.storage.sync.set({bookmarkService:'linkding'}));
    await until(async()=>(await deviceService()).chosen==='linkding','the synced choice is read');
    await worker.evaluate(()=>pbpReconcileBookmarkService());
    assert.equal((await deviceService()).active,'pinboard','an unconnected service chosen on another device switched this device');
    await syncedUntil({state:'ready',stats:overview},'the panel kept the Pinboard tags');
    // The address arrives too (the local token is bound to it): now connected, so this device follows.
    await worker.evaluate(origin=>chrome.storage.sync.set({linkdingUrl:origin+'/linkding/'}),origin);
    await until(async()=>(await deviceService()).active==='linkding','a chosen service this device is connected to is followed');
    await syncedUntil(pinboardOnly,'linkding followed from another device cleared the Pinboard tags');
    await worker.evaluate(()=>chrome.storage.sync.set({bookmarkService:'pinboard'}));
    await syncedUntil({state:'ready',stats:overview},'Pinboard chosen on another device (connected here) reloaded the Pinboard tags');
    // A local bookmarkService write is not the choice while sync is on; the
    // token removal after it decides the panel, which must still follow
    // Pinboard (asking for a token, not explaining linkding).
    await worker.evaluate(async()=>{await chrome.storage.local.set({bookmarkService:'linkding'});await chrome.storage.local.remove('pinboardToken');});
    await syncedUntil({state:'no-token',stats:en.tagGovNeedToken.message},'a local bookmarkService write was taken as the setting while settings sync is on');
  }finally{
    await synced.close();
    await worker.evaluate(async before=>{
      await chrome.storage.local.remove(['cached_user_tags','pinboardToken','pinboardTokenVerified','bookmarkService','bookmarkServiceActive','optSyncEnabled']);await chrome.storage.local.set(before.local);
      await chrome.storage.sync.remove(['bookmarkService','syncApiKeys','linkdingUrl']);await chrome.storage.sync.set(before.sync);
    },beforeSync);
  }
  console.log('settings Tags panel reloads on a bookmark service change: Pinboard tags in, linkding explanation back, in local and in sync');
  });
  await block('settings appearance, shortcuts and reader reset',[],async()=>{
  // Exercise the page's real tab bindings while settings/theme loading pause.
  // These fixtures touch only this isolated extension's APIs and script load.
  await worker.evaluate(()=>chrome.storage.local.set({optSyncEnabled:false,_migrationV2:true,themePresetKey:'nord-night',optTheme:'auto'}));
  async function appearancePage({hash='',holdSettings=false,holdTheme=false,failFirst=false}={}){
    const page=await ctx.newPage();
    await page.addInitScript(({holdSettings,holdTheme,failFirst})=>{
      let releaseSettings;
      const settingsReady=new Promise(resolve=>{releaseSettings=resolve;});
      const state=window.appearanceFixture={loads:0,settingsWaiting:false,releaseSettings,releaseTheme:null};
      if(holdSettings){
        for(const area of [chrome.storage.local,chrome.storage.sync]){
          const get=area.get.bind(area);
          area.get=(query,...rest)=>{
            const result=get(query,...rest);
            if(query&&typeof query==='object'&&(Array.isArray(query)?query.includes('optPrivateDefault'):Object.hasOwn(query,'optPrivateDefault'))){
              state.settingsWaiting=true;
              return settingsReady.then(()=>result);
            }
            return result;
          };
        }
      }
      const append=Element.prototype.appendChild;
      Element.prototype.appendChild=function(node){
        if(this===document.head&&node.tagName==='SCRIPT'&&node.src.endsWith('/pinboard-themes.js')){
          state.loads++;
          if(failFirst&&state.loads===1){
            setTimeout(()=>node.dispatchEvent(new Event('error')),0);
            return node;
          }
          if(holdTheme){state.releaseTheme=()=>append.call(this,node);return node;}
        }
        return append.call(this,node);
      };
    },{holdSettings,holdTheme,failFirst});
    await page.goto(pageUrl+'options.html'+hash);
    return page;
  }
  const lazy=await appearancePage({holdTheme:true});
  try{
    await lazy.waitForFunction(()=>document.documentElement.dataset.optionsReady==='1');
    assert.equal(await lazy.evaluate(()=>appearanceFixture.loads),0,'other settings tabs loaded full themes');
    await lazy.locator('#tab-appearance').click();
    await lazy.locator('#tab-general').click();
    await lazy.locator('#tab-appearance').click();
    await until(()=>lazy.evaluate(()=>appearanceFixture.loads===1),'first appearance click loads one script');
    await lazy.locator('.theme-preset-btn[data-theme="paper-ink"]').click();
    await lazy.evaluate(()=>appearanceFixture.releaseTheme());
    await lazy.waitForFunction(()=>document.getElementById('preset-preview-content').textContent.length>0);
    assert(await lazy.evaluate(()=>document.getElementById('preset-preview-content').textContent===PINBOARD_THEMES['paper-ink'].css),'the pending load did not render the current preset');
    await lazy.locator('#tab-general').click();
    await lazy.locator('#tab-appearance').click();
    assert.equal(await lazy.evaluate(()=>appearanceFixture.loads),1,'revisiting appearance loaded another script');
  }finally{await lazy.close();}
  const early=await appearancePage({hash:'#appearance',holdSettings:true,holdTheme:true});
  try{
    await until(()=>early.evaluate(()=>appearanceFixture.settingsWaiting),'appearance restore waits for settings');
    await early.locator('#tab-general').click();
    await early.locator('#tab-appearance').click();
    assert.equal(await early.evaluate(()=>appearanceFixture.loads),0,'appearance loaded before its settings were ready');
    // A slow first settings read can outlast the page's fallback reveal.
    // Choose twice while the old stored preset is still on its way.
    await early.locator('.theme-preset-btn[data-theme="paper-ink"]').click();
    await early.locator('.theme-preset-btn[data-theme="dracula"]').click();
    await early.evaluate(()=>appearanceFixture.releaseSettings());
    await until(()=>early.evaluate(()=>appearanceFixture.loads===1),'restore and early click share one theme load');
    await early.emulateMedia({colorScheme:'dark'});
    await early.evaluate(()=>appearanceFixture.releaseTheme());
    await early.waitForFunction(()=>document.getElementById('preset-preview-content').textContent.length>0);
    assert(await early.locator('#tab-appearance').evaluate(button=>button.classList.contains('active')),'restored appearance tab lost its active state');
    assert.equal(await early.evaluate(()=>appearanceFixture.loads),1,'restored appearance load was duplicated');
    assert(await early.evaluate(()=>document.getElementById('preset-preview-content').textContent===PINBOARD_THEMES.dracula.css),'stored preset overrode the early selection');
    await until(async()=>(await worker.evaluate(()=>chrome.storage.local.get('themePresetKey'))).themePresetKey==='dracula','early selection persisted');
  }finally{await early.close();}
  const retry=await appearancePage({hash:'#appearance',failFirst:true});
  try{
    await retry.waitForFunction(()=>document.documentElement.dataset.optionsReady==='1'&&appearanceFixture.loads===1);
    await retry.locator('#tab-general').click();
    await retry.locator('#tab-appearance').click();
    await retry.waitForFunction(()=>appearanceFixture.loads===2&&document.getElementById('preset-preview-content').textContent.length>0);
  }finally{await retry.close();}
  console.log('appearance stays lazy, waits for settings on restored/early visits, deduplicates opens and retries a failed script load');
  // Three states the options page keeps in closures: the preset buttons after
  // a saved theme is picked, the shown shortcuts after the shortcut page is
  // visited, and the per-provider reader model overrides after a tab reset.
  const stored=keys=>worker.evaluate(async keys=>({...await chrome.storage.sync.get(keys),...await chrome.storage.local.get(keys)}),keys);
  await worker.evaluate(async()=>{
    await chrome.storage.local.set({aiProvider:'gemini',previewAiModelByProvider:{gemini:'g-x',openai:'o-y'}});
  });
  const options=await openOptions();
  await options.evaluate(()=>syncSetLarge('savedThemes',[{name:'Mine',css:'a{color:red}'}]));
  await options.goto('about:blank');
  await gotoOptions(options,'#appearance');
  try{
    await options.locator('.theme-preset-btn[data-theme="nord-night"]').click();
    await until(async()=>(await stored(['themePresetKey'])).themePresetKey==='nord-night','preset stored');
    await options.locator('.saved-theme-btn').first().click();
    await until(async()=>(await stored(['themePresetKey'])).themePresetKey==='','saved theme cleared the preset key');
    const pressed=await options.evaluate(()=>[...document.querySelectorAll('.theme-preset-btn')].filter(b=>b.getAttribute('aria-pressed')==='true'||b.classList.contains('active')).map(b=>b.dataset.theme));
    assert.deepEqual(pressed,[''],'only "No preset" is pressed after a saved theme was chosen');
    assert(await options.locator('#preset-preview-section').evaluate(el=>el.hidden),'the preset CSS preview is hidden with no preset');
    // Shortcuts: a binding made on chrome://extensions/shortcuts shows on return.
    await options.evaluate(()=>{chrome.commands.getAll=async()=>[{name:'_execute_action',shortcut:''}];});
    await options.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    const slot=options.locator('[data-command]').first();
    const cmd=await slot.getAttribute('data-command');
    await options.evaluate(c=>{chrome.commands.getAll=async()=>[{name:c,shortcut:'Alt+Shift+Q'}];},cmd);
    await options.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await until(async()=>(await slot.textContent()).includes('Alt+Shift+Q'),'shortcut slot refreshed when the page became visible again');
    // Reader tab reset clears the overrides of every provider, not the shown one only.
    await options.locator('#tab-reader').click();
    await options.locator('#reset-panel-btn').click();
    await options.locator('.confirm-yes').click();
    await until(async()=>{const m=(await stored(['previewAiModelByProvider'])).previewAiModelByProvider;return m&&m.gemini==='';},'reader reset saved');
    const map=(await stored(['previewAiModelByProvider'])).previewAiModelByProvider;
    assert(Object.values(map).every(v=>v===''),'every provider override is cleared: '+JSON.stringify(map));
  }finally{await options.close();}
  // R4-P2: With local optSyncEnabled=false, cloud syncApiKeys=true, and legacy
  // local obsidian* keys (no exportTargets stored in either area), opening
  // real options.html and turning off credential sync must leave both
  // SETTINGS_DEFAULTS.exportTargets and chrome.storage.sync.exportTargets empty.
  const beforeObsKeys=await worker.evaluate(async()=>({
    local:await chrome.storage.local.get(['optSyncEnabled','obsidianEnabled','obsidianVault','obsidianFolder','exportTargets']),
    sync:await chrome.storage.sync.get(['syncApiKeys','exportTargets']),
  }));
  await worker.evaluate(async()=>{
    await chrome.storage.local.remove('exportTargets');
    await chrome.storage.sync.remove('exportTargets');
    await chrome.storage.local.set({optSyncEnabled:false,obsidianEnabled:true,obsidianVault:'FixtureVault',obsidianFolder:'FixtureFolder'});
    await chrome.storage.sync.set({syncApiKeys:true});
  });
  const obsOptions=await openOptions('#storage');
  try{
    await obsOptions.locator('label.switch:has(#opt-sync-api-keys)').click();
    await obsOptions.locator('.confirm-yes').click();
    await until(async()=>(await worker.evaluate(()=>chrome.storage.sync.get('syncApiKeys'))).syncApiKeys===false,'credential sync turned off');
    const afterSyncTargets=(await worker.evaluate(()=>chrome.storage.sync.get('exportTargets'))).exportTargets;
    const pageDefaultKeys=await obsOptions.evaluate(()=>Object.keys(SETTINGS_DEFAULTS.exportTargets||{}));
    assert.deepEqual(afterSyncTargets||{},{},'local Obsidian vault leaked into chrome.storage.sync.exportTargets');
    assert.deepEqual(pageDefaultKeys,[],'SETTINGS_DEFAULTS.exportTargets was mutated in memory');
  }finally{
    await obsOptions.close();
    await worker.evaluate(async before=>{
      await chrome.storage.local.remove(['optSyncEnabled','obsidianEnabled','obsidianVault','obsidianFolder','exportTargets']);
      await chrome.storage.sync.remove(['syncApiKeys','exportTargets']);
      await chrome.storage.local.set(before.local);
      await chrome.storage.sync.set(before.sync);
    },beforeObsKeys);
  }
  console.log('settings: saved theme releases the preset, shortcuts refresh on return, reader reset clears every provider override');
  });
  await block('archive log follows the bookmark connection',['linkding'],async()=>{
  // The archive log lists page URLs (private bookmarks included) for the
  // connection that saved them. A change of service or of the connection's
  // credential, made in another tab or on another device, reaches an open
  // Settings page only as a storage event; the log must switch to the new
  // connection's rows then, not keep the previous connection's on screen.
  const linkdingAccount=await worker.evaluate(async()=>(await pbpReadBookmarkConnection()).account);
  assert(linkdingAccount.startsWith('linkding:'),'linkding is connected for this block');
  const before=await worker.evaluate(async()=>({local:await chrome.storage.local.get(['bookmarkService','bookmarkServiceActive','pinboardToken','_waybackLog']),credential:(await loadSettings()).linkdingToken}));
  const pinboardUrl='https://pinboard-private.test/only-pinboard', linkdingUrl='https://linkding-private.test/only-linkding';
  await worker.evaluate(async({linkdingAccount,pinboardUrl,linkdingUrl})=>{
    const ts=Date.now();
    await chrome.storage.local.set({pinboardToken:obfuscateKey('logfixture:0123456789ABCDEF0123'),
      _waybackLog:[{url:pinboardUrl,ts,outcome:'requested',account:'logfixture'},{url:linkdingUrl,ts,outcome:'requested',account:linkdingAccount}]});
  },{linkdingAccount,pinboardUrl,linkdingUrl});
  const options=await openOptions('#archive');
  const shown=()=>options.locator('#wayback-log .wayback-log-url-text').allTextContents();
  const showing=(want,label)=>until(async()=>JSON.stringify(await shown())===JSON.stringify(want),label).catch(async e=>{throw new Error(e.message+' shown: '+JSON.stringify(await shown()));});
  try{
    await showing([linkdingUrl],'the linkding connection shows only its own archive rows');
    await worker.evaluate(()=>chrome.storage.local.set({bookmarkService:'pinboard',bookmarkServiceActive:'pinboard'}));
    await showing([pinboardUrl],'Pinboard chosen elsewhere: the log switched to the Pinboard rows');
    await worker.evaluate(()=>chrome.storage.local.set({bookmarkService:'linkding',bookmarkServiceActive:'linkding'}));
    await showing([linkdingUrl],'linkding chosen elsewhere: the log switched back to the linkding rows');
    // A new linkding connection (a fresh connection id from Connect) is a
    // different owner: the previous connection's rows must leave the page.
    await worker.evaluate(async credential=>{const value=JSON.parse(credential);value.connectionId='another-connection';await persistSettings({linkdingToken:JSON.stringify(value)});},before.credential);
    assert.notEqual(await worker.evaluate(async()=>(await pbpReadBookmarkConnection()).account),linkdingAccount,'the credential change did not change the owner');
    await showing([],'a new linkding connection elsewhere: the previous connection\'s rows left the page');
  }finally{
    await options.close();
    await worker.evaluate(async before=>{
      await persistSettings({linkdingToken:before.credential});
      await chrome.storage.local.remove(['bookmarkService','bookmarkServiceActive','pinboardToken','_waybackLog']);await chrome.storage.local.set(before.local);
    },before);
  }
  assert.equal(await worker.evaluate(async()=>(await pbpReadBookmarkConnection()).account),linkdingAccount,'the linkding connection was not restored');
  console.log('archive log follows service and credential changes made elsewhere');
  });
  // User ruling 2026-11-02: a tab address with a #fragment that linkding has
  // not saved is looked up once more without the fragment (/check/ matches the
  // URL exactly). A hit puts a notice above the form; "edit" moves the form to
  // that bookmark and its address, "save as new" keeps the #fragment address.
  // A failed first lookup or an address without a fragment asks once.
  await block('linkding #fragment address saved without it',['linkding'],async()=>{
    const base=origin+'/article', hashed=base+'#section-2';
    const checkedSince=since=>requests.slice(since).filter(r=>r.service==='linkding'&&r.path.startsWith('bookmarks/check')).map(r=>new URLSearchParams(r.query).get('url'));
    const writesSince=since=>requests.slice(since).filter(r=>r.service==='linkding'&&(r.method==='POST'||r.method==='PATCH')&&r.path.startsWith('bookmarks/')&&!r.path.startsWith('bookmarks/check'));
    const seed=()=>{const now=serverNow();records.linkding.set('41',{id:41,url:base,title:'Saved original',description:'Original description',notes:'Original notes',web_archive_snapshot_url:null,is_archived:false,unread:false,shared:false,tag_names:['kept'],date_added:now,date_modified:now});};
    const notice=popup=>popup.locator('.form-body > .feedback-card',{hasText:'This page is already saved under its address without the # part.'});
    const openAt=async address=>{await forgetLookups();await article.goto(address);const since=requests.length;const popup=await openOnTab();return {popup,since};};
    // 1. Not saved with the fragment, saved without it: one more lookup, the notice.
    seed();
    let {popup,since}=await openAt(hashed);
    await settled(popup,'missing');
    await notice(popup).waitFor({timeout:10000});
    assert.deepEqual(checkedSince(since),[hashed,base],'the lookup did not ask once more without the fragment');
    assert.equal(await popup.locator('#url-input').inputValue(),hashed,'the notice changed the address to save');
    assert(await popup.locator('#existing-banner').isHidden(),'the #fragment address was shown as an existing bookmark');
    // Edit: the form moves to that bookmark and its address, with no new request.
    const beforeEdit=requests.length;
    await notice(popup).getByRole('button',{name:'Edit that bookmark'}).click();
    await settled(popup,'found');
    await notice(popup).waitFor({state:'detached',timeout:5000}).catch(()=>{throw new Error('the notice stayed after Edit');});
    assert.equal(await popup.locator('#url-input').inputValue(),base,'Edit did not move the form to the saved address');
    assert.equal(await popup.locator('#title-input').inputValue(),'Saved original','Edit did not load the saved bookmark');
    assert.equal(await popup.locator('#linkding-description-input').inputValue(),'Original description');
    assert(await popup.locator('#existing-banner').isVisible(),'Edit did not show the existing-bookmark banner');
    assert.deepEqual(checkedSince(beforeEdit),[],'Edit asked the server again for a bookmark the probe already holds');
    await popup.locator('#title-input').fill('Edited original');
    const beforeUpdate=requests.length;
    await popup.locator('#submit-btn').click();
    await until(()=>records.linkding.get('41')?.title==='Edited original','the edit saved onto the original bookmark');
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    assert.equal(records.linkding.size,1,'Edit then Save created another bookmark');
    assert(writesSince(beforeUpdate).every(r=>r.method==='PATCH'||r.data?.url===base),'a write went to another address: '+JSON.stringify(writesSince(beforeUpdate).map(r=>r.data?.url)));
    await popup.evaluate(()=>pbpDiscardPopupDraft());await popup.close();
    // Save as new: the #fragment address becomes its own bookmark; the original is untouched.
    records.linkding.clear();seed();
    ({popup,since}=await openAt(hashed));
    await notice(popup).waitFor({timeout:10000});
    const beforeNew=requests.length;
    await notice(popup).getByRole('button',{name:'Save as new bookmark'}).click();
    await until(()=>linkdingCreates(beforeNew).length>0,'Save as new sent a create');
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    assert.deepEqual(linkdingCreates(beforeNew).map(r=>r.data.url),[hashed],'Save as new did not create the #fragment address');
    assert.equal(records.linkding.get('41').title,'Saved original','Save as new changed the original bookmark');
    assert.deepEqual([...records.linkding.values()].map(b=>b.url).sort(),[base,hashed].sort());
    await notice(popup).waitFor({state:'detached',timeout:5000}).catch(()=>{throw new Error('the notice stayed after Save as new');});
    await popup.close();
    // Save pressed while the probe is still out: it waits for the probe, and a
    // hit stops it there (nothing sent) so the notice decides; Save as new then
    // creates only the #fragment address.
    records.linkding.clear();seed();
    let releaseCheck;holdLinkdingCheck={url:base,promise:new Promise(resolve=>{releaseCheck=resolve;})};
    ({popup,since}=await openAt(hashed));
    await settled(popup,'missing');
    await until(()=>checkedSince(since).includes(base),'the probe asked without the fragment');
    const beforeRace=requests.length;
    await popup.locator('#submit-btn').click();
    await popup.waitForFunction(()=>document.getElementById('submit-btn').classList.contains('loading'));
    releaseCheck();holdLinkdingCheck=null;
    await notice(popup).waitFor({timeout:10000});
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    assert.equal(writesSince(beforeRace).length,0,'a save pressed during the probe went out before the user chose');
    assert.equal(await popup.locator('#url-input').inputValue(),hashed,'the stopped save changed the address');
    await notice(popup).getByRole('button',{name:'Save as new bookmark'}).click();
    await until(()=>linkdingCreates(beforeRace).length>0,'Save as new after a stopped save sent a create');
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    assert.deepEqual(linkdingCreates(beforeRace).map(r=>r.data.url),[hashed],'Save as new after a stopped save did not create the #fragment address');
    assert.equal(records.linkding.get('41').title,'Saved original');
    await popup.close();
    // A probe slower than the save's bound: the save goes on with the #fragment
    // address, and no notice comes up after it (nothing to edit mid-save).
    records.linkding.clear();seed();
    holdLinkdingCheck={url:base,promise:new Promise(resolve=>{releaseCheck=resolve;})};
    ({popup,since}=await openAt(hashed));
    await settled(popup,'missing');
    await until(()=>checkedSince(since).includes(base),'the slow probe asked without the fragment');
    await popup.evaluate(()=>{window.__slowProbe=bookmarkLookup.fragmentProbe;});
    // The create is held too, so the probe answers while the save is still out.
    let releaseCreate;holdLinkdingCreate=new Promise(resolve=>{releaseCreate=resolve;});
    const beforeSlow=requests.length;
    await popup.locator('#submit-btn').click();
    await until(()=>linkdingCreates(beforeSlow).length>0,'the save went on past a slow probe');
    releaseCheck();holdLinkdingCheck=null;
    // The released probe answers "saved without the fragment": no notice may follow mid-save.
    await popup.waitForFunction(()=>window.__slowProbe?.settled===true);
    assert(await popup.locator('#submit-btn').evaluate(b=>b.classList.contains('loading')),'the save was no longer out when the probe answered');
    assert.equal(await notice(popup).count(),0,'a notice came up while the save was out');
    releaseCreate();holdLinkdingCreate=null;
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    assert.deepEqual(linkdingCreates(beforeSlow).map(r=>r.data.url),[hashed]);
    assert.equal(await notice(popup).count(),0,'a notice came up after the save');
    await popup.close();
    // The notice was up when Save was pressed: that press is the user's choice
    // (as Save as new), the #fragment address is saved and the notice goes.
    records.linkding.clear();seed();
    ({popup,since}=await openAt(hashed));
    await notice(popup).waitFor({timeout:10000});
    const beforeInformed=requests.length;
    await popup.locator('#submit-btn').click();
    await until(()=>linkdingCreates(beforeInformed).length>0,'Save with the notice up sent a create');
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    assert.deepEqual(linkdingCreates(beforeInformed).map(r=>r.data.url),[hashed]);
    await notice(popup).waitFor({state:'detached',timeout:5000}).catch(()=>{throw new Error('the notice stayed up after the save it was passed by');});
    await popup.close();
    // 2. An address without a fragment: one lookup, no notice.
    records.linkding.clear();seed();
    ({popup,since}=await openAt(base));
    await settled(popup,'found');
    // A settle point after the open: a save, whose own requests come after any probe.
    const beforePlain=requests.length;
    await popup.locator('#submit-btn').click();
    await until(()=>writesSince(beforePlain).length>0,'a save on the plain address');
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    assert.deepEqual(checkedSince(since).slice(0,checkedSince(since).length-checkedSince(beforePlain).length),[base],'an address without a fragment was looked up more than once');
    assert.equal(await notice(popup).count(),0);
    await popup.evaluate(()=>pbpDiscardPopupDraft());await popup.close();
    // 3. The first lookup fails: no second lookup, the failure is named.
    records.linkding.clear();seed();checkDown.linkding=true;
    ({popup,since}=await openAt(hashed));
    await settled(popup,'failed');
    // A settle point: Save runs the duplicate check again and stops on it.
    await popup.locator('#submit-btn').click();
    await until(()=>checkedSince(since).length>=2,'Save ran the duplicate check again');
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    assert.deepEqual(checkedSince(since),[hashed,hashed],'a failed lookup was followed by a lookup without the fragment');
    assert.equal(await notice(popup).count(),0,'a failed lookup showed the #fragment notice');
    assert.equal(writesSince(since).length,0,'a save went out after the duplicate check failed');
    checkDown.linkding=false;
    await popup.evaluate(()=>pbpDiscardPopupDraft());await popup.close();
    records.linkding.clear();await forgetLookups();await article.goto(origin+'/article');
    console.log('linkding #fragment address: one more lookup without it, a notice with Edit and Save as new; no fragment or a failed lookup asks once');
  });
  await block('linkding browsing checks',['linkding'],async()=>{
    const checksSince=since=>requests.slice(since).filter(r=>r.service==='linkding'&&r.path.startsWith('bookmarks/check')).map(r=>new URLSearchParams(r.query).get('url'));
    const setSettings=values=>worker.evaluate(async values=>{await chrome.storage.local.set(values);await new Promise(r=>setTimeout(r,0));invalidateSettingsCache();},values);
    // 1. The settings page: the switch sits with linkding's connection only,
    // starts off, and is stored as switched; there the general status row
    // gives way to a note pointing at it.
    const options=await openOptions();
    for(const service of ['pinboard','karakeep','linkding']){
      await options.locator('#tab-general').click();
      await options.locator(`input[name="bookmark-service"][value="${service}"]`).check();
      assert.equal(await options.locator('#opt-linkding-preload').isVisible(),service==='linkding',service+': browsing-check switch visibility');
      await options.locator('#tab-popup').click();
      const active=await worker.evaluate(async()=>(await pbpReadBookmarkConnection()).service);
      await options.waitForFunction(active=>document.getElementById('check-status-linkding-note').hidden===(active!=='linkding'),active);
      assert.equal(await options.locator('#opt-check-bookmark-status').isVisible(),active!=='linkding',service+': general status row visibility');
      assert.equal(await options.locator('#check-status-linkding-note').isVisible(),active==='linkding',service+': linkding note visibility');
    }
    await options.locator('#tab-general').click();
    assert.equal(await options.locator('#opt-linkding-preload').isChecked(),false,'the browsing-check switch does not start off');
    const stored=()=>worker.evaluate(()=>chrome.storage.local.get('linkdingPreload').then(row=>row.linkdingPreload));
    await options.locator('#opt-linkding-preload').check();
    await until(async()=>await stored()===true,'switching on was stored');
    await options.locator('#opt-linkding-preload').uncheck();
    await until(async()=>await stored()===false,'switching off was stored');
    await options.close();
    await article.bringToFront();
    const articleTab=await worker.evaluate(async address=>{
      const [tab]=await chrome.tabs.query({active:true,lastFocusedWindow:true});
      return tab?.url===address?tab.id:null;
    },article.url());
    assert.ok(Number.isInteger(articleTab),'the article is not the focused tab');
    const articleIcon=()=>worker.evaluate(id=>_lastIconState.get(id)??null,articleTab);
    // The worker writes this mirror after checking (or skipping) the page.
    // Require a transition to the exact tab and URL. Comparing a worker
    // timestamp to a Node wall clock loses valid events on clock corrections.
    const visit=async(address,inPage=false)=>{
      const read=()=>worker.evaluate(async address=>{
        const row=(await chrome.storage.session.get('_currentTab'))._currentTab;
        return {tabId:row?.tabId??null,sameUrl:row?.url===address};
      },address);
      const matches=row=>row.tabId===articleTab&&row.sameUrl;
      assert.notEqual(article.url(),address,'expected a change of article URL');
      assert.ok(!matches(await read()),'target already mirrored before navigation');
      if(inPage)await article.evaluate(url=>history.pushState(null,'',url),address);
      else await article.goto(address);
      let last;
      await until(async()=>matches(last=await read()),
        ()=>`worker mirror for ${new URL(address).search} on tab ${articleTab}, last ${JSON.stringify(last)}`);
    };
    const now=serverNow();
    records.linkding.set('51',{id:51,url:origin+'/article?saved',title:'Saved',description:'',notes:'',web_archive_snapshot_url:null,is_archived:false,unread:false,shared:false,tag_names:[],date_added:now,date_modified:now});
    // 2. Off, even with the general status icon on: tab events ask nothing
    // and leave the icon; the popup asks once on open.
    await setSettings({optCheckBookmarkStatus:true,linkdingPreload:false});
    let since=requests.length;
    await visit(origin+'/article?off');await visit(origin+'/article?saved');
    assert.deepEqual(checksSince(since),[],'linkding was asked while browsing with the switch off');
    // A new document with no record of the icon may get the default icon set
    // again (the browser already reset it: no visible change); never a state.
    assert.ok([null,'default'].includes(await articleIcon()),'the toolbar icon showed a state with the switch off: '+await articleIcon());
    let popup=await openOnTab();await settled(popup,'found');
    assert.deepEqual(checksSince(since),[origin+'/article?saved'],'the popup did not ask exactly once');
    await popup.close();
    // A save marks its page saved. An in-page route change to another page
    // (Chromium keeps the icon, and reports the change as status "loading"
    // with the new url, like a new document) asks nothing and must not keep
    // that "saved".
    await worker.evaluate(({id,url})=>setIcon(id,'saved',url),{id:articleTab,url:article.url()});
    since=requests.length;
    const routed=origin+'/article?routed';
    await visit(routed,true);
    assert.equal(await articleIcon(),'default','the saved page\'s icon stayed up on another page');
    assert.deepEqual(checksSince(since),[],'linkding was asked on a route change with the switch off');
    // The same after the worker that set "saved" was stopped: the browser
    // keeps the tab's icon, the next worker starts with no record of it.
    await worker.evaluate(({id,url})=>setIcon(id,'saved',url),{id:articleTab,url:routed});
    await worker.evaluate(()=>{_iconPageUrl.clear();_lastIconState.clear();_lastCheckedUrl.clear();});
    since=requests.length;
    await visit(origin+'/article?rerouted',true);
    assert.equal(await articleIcon(),'default','after a worker restart the saved page\'s icon stayed up on another page');
    assert.deepEqual(checksSince(since),[],'linkding was asked on a route change after a worker restart');
    // 3. On, with the general status icon off: each page is asked once, the
    // icon follows, and the popup opened there asks nothing more.
    await setSettings({optCheckBookmarkStatus:false,linkdingPreload:true});
    await worker.evaluate(()=>statusCache.clear());
    since=requests.length;
    await visit(origin+'/article?on');
    assert.deepEqual(checksSince(since),[origin+'/article?on'],'the page was not asked once while browsing');
    assert.equal(await articleIcon(),'default');
    await visit(origin+'/article?saved');
    assert.deepEqual(checksSince(since),[origin+'/article?on',origin+'/article?saved']);
    assert.equal(await articleIcon(),'saved','the icon did not show the saved page');
    const beforePopup=requests.length;
    popup=await openOnTab();await settled(popup,'found');
    assert.deepEqual(checksSince(beforePopup),[],'the popup asked again after the browsing check');
    await popup.close();
    // 4. A stopped worker loses its memory cache: the next one answers the
    // popup from the storage.session copy, without asking linkding again.
    await worker.evaluate(()=>statusCache.clear());
    popup=await openOnTab();await settled(popup,'found');
    assert.deepEqual(checksSince(beforePopup),[],'the popup asked again once the memory cache was gone');
    await popup.close();
    // 5. Switching it off drops the copy and the icon. It is a display
    // setting, not a connection change: saves already on their way keep
    // the connection they were sent with (the auth epoch stays).
    const epochBefore=await worker.evaluate(()=>_bookmarkAuthEpoch);
    await worker.evaluate(()=>chrome.storage.local.set({linkdingPreload:false}));
    await until(async()=>!(await worker.evaluate(()=>chrome.storage.session.get('_linkdingStatus').then(row=>!!row._linkdingStatus)))&&await articleIcon()==='default','switching off dropped the copy and the icon');
    assert.equal(await worker.evaluate(()=>_bookmarkAuthEpoch),epochBefore,'switching browsing checks counted as a connection change');
    console.log('linkding browsing checks: off asks only on popup open; on asks once per page, shows the icon and serves the popup, across a worker restart');
  });
  await block('linkding page information from the browser or the server',['linkding'],async()=>{
    const spa=origin+'/article-spa';
    const checksSince=since=>requests.slice(since).filter(r=>r.service==='linkding'&&r.path.startsWith('bookmarks/check'));
    const options=await openOptions();
    await options.locator('#tab-general').click();
    assert.equal(await options.locator('#opt-linkding-browser-metadata').isChecked(),true,'the browser page information switch does not start on');
    const stored=()=>worker.evaluate(()=>chrome.storage.local.get('linkdingBrowserMetadata').then(row=>row.linkdingBrowserMetadata));
    await options.locator('.switch:has(#opt-linkding-browser-metadata) .switch-track').click();
    await until(async()=>await stored()===false,'switching off was stored');
    await options.locator('.switch:has(#opt-linkding-browser-metadata) .switch-track').click();
    await until(async()=>await stored()===true,'switching on was stored');
    await options.close();
    // Forget earlier answers, in memory and in the storage.session copy.
    const forget=forgetLookups;
    const openSpa=async()=>{await forget();await article.goto(spa);await article.waitForFunction(()=>document.title==='Browser title');const since=requests.length;const popup=await openOnTab();await settled(popup,'missing');return {popup,since};};
    // On (default): the browser's page, as today.
    let {popup,since}=await openSpa();
    assert.deepEqual([await popup.locator('#title-input').inputValue(),await popup.locator('#linkding-description-input').inputValue()],['Browser title','Browser description']);
    await popup.close();
    // Off: what linkding read in the popup's own check, sent as known.
    await worker.evaluate(()=>chrome.storage.local.set({linkdingBrowserMetadata:false}));
    ({popup,since}=await openSpa());
    assert.deepEqual([await popup.locator('#title-input').inputValue(),await popup.locator('#linkding-description-input').inputValue()],['Served title','Served description'],'the server-read page information was not used');
    assert.equal(checksSince(since).length,1,'the popup asked linkding more than once');
    const beforeSave=requests.length;
    await popup.locator('#submit-btn').click();
    await until(()=>linkdingCreates(beforeSave).length>0,'the save sent a create');
    const create=linkdingCreates(beforeSave)[0];
    assert.deepEqual([create.query,create.data.title,create.data.description],['?disable_scraping','Served title','Served description']);
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    await popup.close();
    // An existing bookmark keeps its own values with the switch off.
    ({popup}=await (async()=>{await forget();const p=await openOnTab();await settled(p,'found');return {popup:p};})());
    assert.deepEqual([await popup.locator('#title-input').inputValue(),await popup.locator('#linkding-description-input').inputValue()],['Served title','Served description']);
    await popup.close();
    records.linkding.clear();
    // A title the user typed before the check answered is theirs.
    let release;holdLinkdingCheck={url:spa,promise:new Promise(resolve=>{release=resolve;})};
    await forget();await article.goto(spa);
    popup=await openOnTab();
    await popup.locator('#title-input').fill('My title');
    release();holdLinkdingCheck=null;
    await settled(popup,'missing');
    assert.deepEqual([await popup.locator('#title-input').inputValue(),await popup.locator('#linkding-description-input').inputValue()],['My title','Served description']);
    await popup.evaluate(()=>pbpDiscardPopupDraft());await popup.close();
    console.log('linkding page information: the browser\'s by default, linkding\'s from the same check (sent with disable_scraping) when switched off');
  });
  await block('linkding SingleFile after a new bookmark',['linkding'],async()=>{
    const options=await openOptions();
    await options.locator('#tab-general').click();
    const toggle=options.locator('#opt-linkding-singlefile');
    assert.equal(await toggle.isChecked(),false,'the SingleFile switch does not start off');
    assert.equal(await options.locator('#opt-linkding-singlefile-label').getAttribute('data-i18n'),'optLinkdingSingleFile');
    await worker.evaluate(()=>chrome.storage.local.set({linkdingSingleFile:true}));
    // Playwright can dispatch the click before its own scroll reaches the
    // document. A scroll intentionally dismisses an open confirmation.
    // Exercise the short viewport and complete scrolling before each click.
    await options.setViewportSize({width:1060,height:520});
    const requestSingleFile=async()=>{
      await toggle.evaluate(el=>{
        el.scrollIntoView({behavior:'instant',block:'center'});
        return new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
      });
      await toggle.click();
    };
    await requestSingleFile();
    const prompt=await options.locator('.confirm-popover').elementHandle();
    await options.locator('#opt-linkding-singlefile ~ .switch-track').click();
    assert(await prompt.evaluate(el=>el===document.querySelector('.confirm-popover:not(.is-closing)')),'a second click reopened confirmation');
    await options.locator('.confirm-no').click();
    assert.equal(await toggle.isChecked(),false,'a synced preference or cancelling enabled SingleFile');
    await options.locator('.confirm-popover').waitFor({state:'detached'});
    await requestSingleFile();
    assert.equal(await options.locator('.confirm-subject').innerText(),origin+'/linkding/');
    await options.locator('.confirm-yes').click();
    await until(()=>worker.evaluate(async()=>{const row=await chrome.storage.local.get(['linkdingSingleFile','linkdingSingleFileOwner']);return row.linkdingSingleFile===true&&row.linkdingSingleFileOwner===(await pbpReadBookmarkConnection()).account;}),'SingleFile confirmation was not bound to this device and connection');
    assert.equal(await worker.evaluate(async()=>Object.keys(await chrome.storage.sync.get('linkdingSingleFileOwner')).length),0);
    await until(()=>toggle.isChecked(),'the confirmed switch did not turn on');
    await options.locator('#connect-linkding').click();
    await until(async()=>!await toggle.isChecked(),'reconnecting silently kept the SingleFile authorization');
    await requestSingleFile();
    await options.locator('.confirm-yes').click();
    await until(()=>toggle.isChecked(),'reconfirmation failed');
    await options.close();
    // This browser has no SingleFile: the message finds no receiver.
    const warnings=[];const onConsole=message=>{if(message.type()==='warning')warnings.push(message.text());};worker.on('console',onConsole);
    try{
      let popup=await openOnTab();await settled(popup,'missing');
      await popup.evaluate(()=>{settings.optAutoCloseAfterSave=true;});
      const before=requests.length;
      await watchSaved(popup);await popup.locator('#submit-btn').click();
      await until(()=>sawSaved(popup),'the create succeeded');
      const create=linkdingCreates(before)[0];
      assert(new URLSearchParams(create.query).has('disable_html_snapshot'),'the create still asked linkding for its own snapshot: '+create.query);
      const en=JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8'));
      await until(()=>popup.evaluate(text=>[...document.querySelectorAll('.feedback-card[data-variant="warning"]')].some(card=>card.textContent.includes(text)),en.singleFileNoResponse.message),'the popup said SingleFile did not respond in its own warning card');
      assert(!(await popup.locator('#status-msg').textContent()).includes(en.singleFileNoResponse.message),'the SingleFile note sits inside the success line');
      assert.equal(await popup.locator('.auto-close-bar').count(),0,'the popup closes over the SingleFile note');
      await until(()=>warnings.some(text=>text.startsWith('[singlefile] no response')),'the worker left no trace');
      assert(!warnings.some(text=>text.includes(origin)),'the trace names the page');
      await popup.close();
      // Updating that bookmark runs nothing and says nothing.
      popup=await openOnTab();await settled(popup,'found');
      const beforeUpdate=warnings.length;
      await popup.locator('#title-input').fill('Edited');await watchSaved(popup);await popup.locator('#submit-btn').click();
      await until(()=>sawSaved(popup),'the update succeeded');
      assert(!(await popup.locator('body').textContent()).includes(en.singleFileNoResponse.message),'an update mentioned SingleFile');
      assert(!warnings.slice(beforeUpdate).some(text=>text.startsWith('[singlefile]')),'an update ran SingleFile');
      await popup.close();
      // An address typed over the page is not what SingleFile would save:
      // linkding keeps its own snapshot of it, and SingleFile is not asked.
      popup=await openOnTab();await settled(popup,'found');
      const typed=origin+'/article-singlefile-typed',beforeTyped=requests.length,warningsBefore=warnings.length;
      await popup.locator('#url-input').fill(typed);
      await popup.locator('#submit-btn').click();
      await until(()=>linkdingCreates(beforeTyped).length>0,'the create for a typed address');
      await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
      const typedCreate=linkdingCreates(beforeTyped)[0];
      assert.equal(typedCreate.data.url,typed);
      assert(!new URLSearchParams(typedCreate.query).has('disable_html_snapshot'),'a typed address asked linkding for no snapshot: '+typedCreate.query);
      assert(!warnings.slice(warningsBefore).some(text=>text.startsWith('[singlefile]')),'SingleFile was asked for a typed address');
      await popup.evaluate(()=>pbpDiscardPopupDraft());await popup.close();
    }finally{worker.off('console',onConsole);}
    console.log('linkding SingleFile: a popup create skips linkding\'s snapshot, asks SingleFile once, says so when it does not answer; an update or a typed address does not');
  });
  // User decision 2026-11-02 (A01, B02): an update from the popup or the reader
  // editor is checked against the bookmark as that form loaded it. Changed
  // elsewhere since, nothing is written; the form shows the new bookmark and
  // keeps the user's edits, and the next press saves on top of it. The check
  // is the duplicate check the save makes anyway: no other read is added.
  const formTags=popup=>popup.evaluate(()=>currentTags.slice());
  const pressStopped=async(popup,writes,key,label)=>{
    const en=JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8'));
    const before=writes().length;await popup.locator('#submit-btn').click();
    await popup.locator('#status-msg').filter({hasText:en[key].message}).waitFor({timeout:10000}).catch(error=>{throw new Error(label+': the update did not stop ('+error.message+')');});
    await popup.waitForFunction(()=>!document.getElementById('submit-btn').classList.contains('loading'));
    assert.equal(writes().length,before,label+': an update made on an older version was written');
  };
  const pressSaved=async(popup,writes,label)=>{
    const before=writes().length;await watchSaved(popup);await popup.locator('#submit-btn').click();
    await until(()=>sawSaved(popup),label).catch(async error=>{console.error({status:await popup.locator('#status-msg').textContent()});throw error;});
    assert(writes().length>before,label+': nothing was written');
  };
  await block('linkding changed elsewhere since loaded',['linkding'],async()=>{
    const id='51',pageAt=origin+'/article';
    records.linkding.set(id,{id:51,url:pageAt,title:'Loaded title',description:'Loaded description',notes:'Loaded notes',web_archive_snapshot_url:null,favicon_url:null,preview_image_url:null,is_archived:false,unread:false,shared:false,tag_names:['kept'],date_added:'2026-10-30T03:01:22.656384Z',date_modified:'2026-10-30T03:01:22.656384Z',website_title:null,website_description:null});
    const row=()=>records.linkding.get(id);
    const patches=()=>requests.filter(r=>r.service==='linkding'&&r.method==='PATCH');
    // Every linkding read: a /check/ (which also makes linkding fetch the page) or a read by ID.
    const reads=()=>requests.filter(r=>r.service==='linkding'&&r.method==='GET'&&/^bookmarks\//.test(r.path));
    const readsSince=n=>reads().slice(n).map(r=>r.path);
    // Another client's PATCH (serializers.py update) stamps date_modified.
    const elsewhere=fields=>Object.assign(row(),fields,{date_modified:serverNow()});
    // A form that loaded fresh from the server.
    let popup=await openOnTab();await settled(popup,'found');
    elsewhere({notes:'Notes from elsewhere',tag_names:['kept','theirs']});
    await popup.locator('#title-input').fill('My title');
    await popup.locator('#tags-input').fill('mine');await popup.locator('#tags-input').press('Enter');
    let readAt=reads().length;
    await pressStopped(popup,patches,'bookmarkChangedElsewhere','linkding popup');
    assert.deepEqual(readsSince(readAt),['bookmarks/check/'],'the check added a read');
    assert.equal(await popup.locator('#title-input').inputValue(),'My title','the stop dropped the edited title');
    assert.equal(await popup.locator('#description-input').inputValue(),'Notes from elsewhere','the stop did not show the notes written elsewhere');
    assert.deepEqual(await formTags(popup),['kept','theirs','mine'],'the tag edit was not made on the tags written elsewhere');
    readAt=reads().length;
    await pressSaved(popup,patches,'linkding popup after the stop');
    assert.deepEqual(readsSince(readAt),['bookmarks/check/']);
    assert.deepEqual([patches().at(-1).data.title,patches().at(-1).data.notes,patches().at(-1).data.tag_names],['My title','Notes from elsewhere',['kept','theirs','mine']]);
    // Unchanged since (linkding answered the update with the bookmark): one read, one write.
    await popup.locator('#title-input').fill('Third title');
    readAt=reads().length;const patchAt=patches().length;
    await pressSaved(popup,patches,'linkding popup, unchanged');
    assert.deepEqual([readsSince(readAt),patches().length-patchAt,row().title],[['bookmarks/check/'],1,'Third title']);
    await popup.close();
    // Within the five-minute cache: the popup loads the cached lookup, and the
    // save's own check finds the newer bookmark.
    await forgetLookups();
    popup=await openOnTab();await settled(popup,'found');await popup.close();
    elsewhere({notes:'Cache-era notes'});
    readAt=reads().length;
    popup=await openOnTab();await settled(popup,'found');
    assert.deepEqual(readsSince(readAt),[],'the reopened popup did not load the cached lookup');
    assert.equal(await popup.locator('#description-input').inputValue(),'Notes from elsewhere','setup: the cached lookup is not the older one');
    await popup.locator('#title-input').fill('Cached title');
    await pressStopped(popup,patches,'bookmarkChangedElsewhere','linkding popup from the cache');
    assert.deepEqual([await popup.locator('#title-input').inputValue(),await popup.locator('#description-input').inputValue()],['Cached title','Cache-era notes']);
    await pressSaved(popup,patches,'linkding popup from the cache, after the stop');
    assert.deepEqual([row().title,row().notes],['Cached title','Cache-era notes']);
    await popup.close();
    // A cached lookup from before the loaded state was kept (a worker from an
    // earlier version, or its storage.session copy) is read again on open.
    await forgetLookups();
    popup=await openOnTab();await settled(popup,'found');await popup.close();
    const stripped=await worker.evaluate(url=>{const entry=statusCache.get(url);if(!entry?.posts?.length)return false;entry.posts=entry.posts.map(({version,...post})=>post);return true;},pageAt);
    assert(stripped,'setup: no cached lookup of the page');
    readAt=reads().length;
    popup=await openOnTab();await settled(popup,'found');
    assert.deepEqual(readsSince(readAt),['bookmarks/check/'],'a cached lookup without its loaded state was used');
    await popup.locator('#title-input').fill('Reloaded title');
    await pressSaved(popup,patches,'linkding popup after reading an old cache entry again');
    await popup.close();
    // The reader editor: Apply is checked against the bookmark it opened on.
    const account=(await worker.evaluate(()=>getCurrentBookmarkAuth())).account;
    await worker.evaluate(async data=>chrome.storage.local.set({md_preview_data_changed:{markdown:'# Runtime article',title:'Runtime article',url:data.url,baseUrl:data.url,account:data.account,tags:[],description:'',source:'local',ts:Date.now()}}),{url:pageAt,account});
    const reader=await ctx.newPage();await reader.goto(pageUrl+'md-preview.html?k=changed');
    try{
      const en=JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8'));
      await reader.locator('#reader-bookmark-edit[aria-busy="false"]').click();await reader.locator('#reader-bookmark-editor:popover-open').waitFor();
      elsewhere({title:'Retitled elsewhere',notes:'Reader-era notes'});
      await reader.locator('#reader-bookmark-tags').fill('kept theirs reader');
      const stoppedAt=patches().length;await reader.locator('#reader-bookmark-apply').click();
      await reader.locator('#reader-bookmark-editor-status').filter({hasText:en.bookmarkChangedElsewhere.message}).waitFor({timeout:10000});
      assert.equal(patches().length,stoppedAt,'a reader edit made on an older version was written');
      assert(await reader.locator('#reader-bookmark-editor:popover-open').count(),'the stop closed the editor');
      assert.deepEqual(await reader.evaluate(()=>['title','notes','tags'].map(name=>document.getElementById('reader-bookmark-'+name).value)),
        ['Retitled elsewhere','Reader-era notes','kept theirs reader'],'the editor did not take the new bookmark around the user\'s edit');
      await reader.locator('#reader-bookmark-apply').click();
      await until(()=>patches().length>stoppedAt,'reader edit after the stop');
      assert.deepEqual([row().title,row().notes,row().tag_names],['Retitled elsewhere','Reader-era notes',['kept','theirs','reader']]);
    }finally{await reader.close();}
    console.log('linkding: popup (fresh, cached, old cache entry) and reader updates stop when the bookmark changed elsewhere, keep the user\'s edits, and save on the next press; no read added');
  });
  await block('Karakeep changed elsewhere since loaded',['karakeep'],async()=>{
    const id='kk51';
    records.karakeep.set(id,{id,title:'Loaded title',note:'Loaded note',summary:null,archived:false,favourited:false,createdAt:'2026-10-30T03:05:10.000Z',modifiedAt:'2026-10-30T03:05:10.000Z',userId:'u1',
      tags:[{id:'tagk',name:'kept',attachedBy:'human'}],content:{type:'link',url:origin+'/article',title:'Site title'},assets:[]});
    const row=()=>records.karakeep.get(id);
    const writes=()=>requests.filter(r=>r.service==='karakeep'&&r.method!=='GET');
    const reads=()=>requests.filter(r=>r.service==='karakeep'&&r.method==='GET'&&/^bookmarks\/(check-url|kk51)$/.test(r.path));
    // Karakeep's AI tags the bookmark: tagging.ts inserts the tag, modifiedAt stays.
    let popup=await openOnTab();await settled(popup,'found');
    row().tags.push({id:'tagai',name:'ai-tag',attachedBy:'ai'});
    await popup.locator('#title-input').fill('My title');
    let readAt=reads().length;
    await pressStopped(popup,writes,'bookmarkChangedElsewhere','Karakeep AI tag');
    assert.deepEqual(reads().slice(readAt).map(r=>r.path),['bookmarks/check-url','bookmarks/kk51'],'the check added a read');
    assert.deepEqual(await formTags(popup),['kept','ai-tag'],'the form did not take the AI tag');
    await pressSaved(popup,writes,'Karakeep after the AI tag');
    assert(!requests.some(r=>r.service==='karakeep'&&r.method==='DELETE'&&r.path==='bookmarks/kk51/tags'),'the update removed the AI tag');
    assert.deepEqual([row().title,row().tags.map(tag=>tag.name)],['My title',['kept','ai-tag']]);
    // Recheck the last successful write, with no extra confirmation when
    // it still matches. A real edit must still stop this very same form.
    await popup.locator('#title-input').fill('Same-form title');
    readAt=reads().length;
    await pressSaved(popup,writes,'Karakeep second update from one form');
    assert.deepEqual(reads().slice(readAt).map(r=>r.path),['bookmarks/check-url','bookmarks/kk51']);
    assert.equal(row().title,'Same-form title');
    // A client edits the note: modifiedAt is stamped.
    Object.assign(row(),{note:'Note from elsewhere',modifiedAt:'2026-10-30T04:00:00.000Z'});
    await popup.locator('#title-input').fill('Second title');
    await pressStopped(popup,writes,'bookmarkChangedElsewhere','Karakeep note edit');
    assert.equal(await popup.locator('#description-input').inputValue(),'Note from elsewhere');
    await pressSaved(popup,writes,'Karakeep after the note edit');
    assert.deepEqual([row().title,row().note],['Second title','Note from elsewhere']);
    await popup.close();
    // Unchanged since loading: the same reads as before, one PATCH.
    popup=await openOnTab();await settled(popup,'found');
    await popup.locator('#title-input').fill('Third title');
    readAt=reads().length;const writeAt=writes().length;
    await pressSaved(popup,writes,'Karakeep, unchanged');
    assert.deepEqual([reads().slice(readAt).map(r=>r.path),writes().slice(writeAt).map(r=>r.method+' '+r.path)],[['bookmarks/check-url','bookmarks/kk51'],['PATCH bookmarks/kk51']]);
    await popup.close();
    console.log('Karakeep: popup updates stop on an AI tag or an edit made elsewhere, keep the user\'s edits, save on the next press; no read added');
  });
  // Review of A01/B02: the user's tag changes are made on the server's newest
  // tags wherever the form's tags came from (a restored draft, the reader's
  // tag line), a field edited on both sides shows the server's value, a
  // partial reader save is not then taken for a change made elsewhere, and a
  // bookmark with a long tag list can still be updated.
  await block('changed elsewhere: tag merges, both-sided edits, long tag lists',['karakeep'],async()=>{
    const en=JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8'));
    const id='kk61',pageAt=origin+'/article';
    records.karakeep.set(id,{id,title:'Loaded title',note:'Loaded note',summary:null,archived:false,favourited:false,createdAt:'2026-10-30T03:05:10.000Z',modifiedAt:'2026-10-30T03:05:10.000Z',userId:'u1',
      tags:[{id:'tagk',name:'kept',attachedBy:'human'},{id:'tag-gone',name:'gone',attachedBy:'human'}],content:{type:'link',url:pageAt,title:'Site title'},assets:[]});
    const row=()=>records.karakeep.get(id);
    const writes=()=>requests.filter(r=>r.service==='karakeep'&&r.method!=='GET');
    const detached=name=>requests.some(r=>r.service==='karakeep'&&r.method==='DELETE'&&r.path===`bookmarks/${id}/tags`&&r.data.tags.some(tag=>tag.tagId==='tag-'+name));
    const aiTag=name=>row().tags.push({id:'tag-'+name,name,attachedBy:'ai'});
    const storedDraft=()=>worker.evaluate(async url=>Object.values(await chrome.storage.session.get(null)).find(r=>r?.pageUrl===url)?.draft||null,pageAt);
    // A draft of a tag edit, restored in a later open after Karakeep's AI tagged the bookmark.
    // The draft removes one tag and adds another.
    let popup=await openOnTab();await settled(popup,'found');
    await popup.locator('.tag-item').filter({hasText:'gone'}).locator('.tag-remove').click();
    await popup.locator('#tags-input').fill('mine');await popup.locator('#tags-input').press('Enter');
    await until(async()=>{const d=await storedDraft();return d?.tags?.includes('mine')&&!d.tags.includes('gone');},'tag edit drafted');
    await popup.close();
    aiTag('ai-tag');
    popup=await openOnTab();await settled(popup,'found');
    assert.deepEqual(await formTags(popup),['kept','mine'],'setup: the draft did not restore the tags');
    await pressStopped(popup,writes,'bookmarkChangedElsewhere','Karakeep restored tag draft');
    assert.deepEqual([...await formTags(popup)].sort(),['ai-tag','kept','mine'],'the stop did not make the drafted tag change (one removed, one added) on the AI-tagged bookmark');
    await pressSaved(popup,writes,'Karakeep restored tag draft after the stop');
    assert(!detached('ai-tag'),'the update from a restored tag draft removed the AI tag');
    assert.deepEqual(row().tags.map(t=>t.name).sort(),['ai-tag','kept','mine']);
    await popup.close();
    // The reader editor: AI tags the bookmark while the user edits the tag line.
    const kkAccount=(await worker.evaluate(()=>getCurrentBookmarkAuth())).account;
    const openReader=async(key,account)=>{
      await worker.evaluate(async data=>chrome.storage.local.set({['md_preview_data_'+data.key]:{markdown:'# Runtime article',title:'Runtime article',url:data.url,baseUrl:data.url,account:data.account,tags:[],description:'',source:'local',ts:Date.now()}}),{url:pageAt,account,key});
      const reader=await ctx.newPage();await reader.goto(pageUrl+'md-preview.html?k='+key);
      await reader.locator('#reader-bookmark-edit[aria-busy="false"]').click();await reader.locator('#reader-bookmark-editor:popover-open').waitFor();
      return reader;
    };
    const editorStatus=reader=>reader.locator('#reader-bookmark-editor-status');
    let reader=await openReader('kkmerge',kkAccount);
    try{
      const shown=await reader.locator('#reader-bookmark-tags').inputValue();
      aiTag('ai-two');
      await reader.locator('#reader-bookmark-tags').fill(shown+' reader');
      const stoppedAt=writes().length;await reader.locator('#reader-bookmark-apply').click();
      await editorStatus(reader).filter({hasText:en.bookmarkChangedElsewhere.message}).waitFor({timeout:10000});
      assert.equal(writes().length,stoppedAt,'a reader tag edit made on an older version was written');
      const merged=(await reader.locator('#reader-bookmark-tags').inputValue()).split(/\s+/).sort();
      assert.deepEqual(merged,['ai-tag','ai-two','kept','mine','reader'],'the reader stop did not make the tag edit on the newest tags');
      await reader.locator('#reader-bookmark-apply').click();
      await until(()=>row().tags.some(t=>t.name==='reader'),'reader tag edit after the stop');
      assert(!detached('ai-two'),'the reader update removed the tag added elsewhere');
      // A partial save (the note is written, attaching a tag fails) leaves the
      // editor open on the bookmark it wrote: the next Apply is not stopped
      // as changed elsewhere by the save's own write.
      // Stamped earlier than this second, so the partial save's own write is
      // what changes the bookmark's loaded state.
      row().modifiedAt='2026-10-30T05:00:00.000Z';
      await reader.locator('#reader-bookmark-edit[aria-busy="false"]').click();await reader.locator('#reader-bookmark-editor:popover-open').waitFor();
      tagsDown.karakeep=true;
      await reader.locator('#reader-bookmark-notes').fill('Partly saved note');
      await reader.locator('#reader-bookmark-tags').fill((await reader.locator('#reader-bookmark-tags').inputValue())+' extra');
      const partialAt=writes().length;await reader.locator('#reader-bookmark-apply').click();
      await until(()=>reader.evaluate(()=>document.getElementById('reader-bookmark-apply')?.getAttribute('aria-busy')==='false')&&writes().length>partialAt,'partial reader save');
      await until(()=>row().note==='Partly saved note','setup: the partial save did not write the note');
      await reader.waitForFunction(()=>document.getElementById('reader-bookmark-apply').getAttribute('aria-busy')==='false');
      assert(await reader.locator('#reader-bookmark-editor:popover-open').count(),'setup: the partial save closed the editor');
      tagsDown.karakeep=false;
      await reader.locator('#reader-bookmark-apply').click();
      await until(()=>row().tags.some(t=>t.name==='extra')||reader.evaluate(t=>document.getElementById('reader-bookmark-editor-status').textContent.includes(t),en.bookmarkChangedElsewhere.message),'retry after the partial save');
      assert(row().tags.some(t=>t.name==='extra'),'the retry after a partial reader save was stopped as changed elsewhere');
    }finally{await reader.close();}
    // linkding: a field edited here and elsewhere shows the server's value.
    await ensureConnected('linkding');
    records.linkding.set('61',{id:61,url:pageAt,title:'Loaded title',description:'',notes:'Loaded notes',web_archive_snapshot_url:null,favicon_url:null,preview_image_url:null,is_archived:false,unread:false,shared:false,tag_names:['kept'],date_added:'2026-10-30T03:01:22.656384Z',date_modified:'2026-10-30T03:01:22.656384Z',website_title:null,website_description:null});
    const ldRow=()=>records.linkding.get('61');
    const patches=()=>requests.filter(r=>r.service==='linkding'&&r.method==='PATCH');
    await forgetLookups();
    popup=await openOnTab();await settled(popup,'found');
    Object.assign(ldRow(),{notes:'Notes written elsewhere',date_modified:serverNow()});
    await popup.locator('#description-input').fill('Notes typed here');
    await pressStopped(popup,patches,'bookmarkChangedElsewhere','linkding both-sided notes');
    assert.equal(await popup.locator('#description-input').inputValue(),'Notes typed here','the stop dropped the notes typed here');
    assert((await popup.locator('#status-msg').textContent()).includes('Notes written elsewhere'),'the stop did not show the notes written elsewhere');
    await pressSaved(popup,patches,'linkding both-sided notes, saved after reading');
    assert.equal(ldRow().notes,'Notes typed here');
    await popup.close();
    const ldAccount=(await worker.evaluate(()=>getCurrentBookmarkAuth())).account;
    reader=await openReader('ldboth',ldAccount);
    try{
      Object.assign(ldRow(),{title:'Title written elsewhere',date_modified:serverNow()});
      await reader.locator('#reader-bookmark-title').fill('Title typed here');
      const stoppedAt=patches().length;await reader.locator('#reader-bookmark-apply').click();
      await editorStatus(reader).filter({hasText:'Title written elsewhere'}).waitFor({timeout:10000}).catch(error=>{throw new Error('the reader stop did not show the title written elsewhere ('+error.message+')');});
      assert.equal(patches().length,stoppedAt);
      assert.equal(await reader.locator('#reader-bookmark-title').inputValue(),'Title typed here');
    }finally{await reader.close();}
    // A bookmark with many long tags: its loaded state still fits, so an
    // update is checked and written instead of being stopped every time.
    const many=Array.from({length:130},(_,i)=>('long-tag-'+String(i).padStart(3,'0')+'-').padEnd(60,'x'));
    Object.assign(ldRow(),{tag_names:many,date_modified:serverNow()});
    await forgetLookups();
    popup=await openOnTab();await settled(popup,'found');
    await popup.locator('#title-input').fill('Many tags title');
    await until(async()=>typeof (await storedDraft())?.title==='string','many-tag draft written');
    assert.equal((await storedDraft()).title,'Many tags title','the draft of a bookmark with many long tags was dropped');
    await pressSaved(popup,patches,'linkding with 130 long tags');
    assert.equal(ldRow().title,'Many tags title');
    await popup.close();
    console.log('changed elsewhere: restored tag drafts and reader tag lines are merged onto the newest tags, both-sided edits show the server value, a partial reader save is not taken for a change elsewhere, long tag lists still update');
  });
  await block('settings quick return to the previous service',['karakeep','linkding'],async()=>{
    // Two connected services: pick the other one and come straight back while
    // the page still handles the first switch. The last pick wins, on the page
    // and on this device, and the page does not take its own switch for a
    // change made elsewhere.
    const options=await openOptions();
    await options.waitForFunction(()=>document.getElementById('opt-linkding-url').value!==''&&document.querySelector('#connection-health .connection-health-row'));
    const pick=service=>options.evaluate(service=>{const radio=document.querySelector('input[name="bookmark-service"][value="'+service+'"]');radio.checked=true;radio.dispatchEvent(new Event('change',{bubbles:true}));},service);
    const stored=()=>options.evaluate(()=>chrome.storage.local.get(['bookmarkService','bookmarkServiceActive']));
    // Hold the service reads that start once the first switch begins, so they are still queued when the second pick arrives.
    await options.evaluate(()=>{
      const read=pbpReadBookmarkServiceState;
      let release;const held=new Promise(resolve=>{release=resolve;});
      window.pbpTestReleaseServiceReads=release;
      pbpReadBookmarkServiceState=async()=>{
        if((await chrome.storage.local.get('bookmarkService')).bookmarkService==='karakeep')await held;
        return read();
      };
    });
    await pick('karakeep');
    await until(async()=>(await stored()).bookmarkServiceActive==='karakeep','the first pick did not switch');
    await pick('linkding');
    await options.evaluate(()=>window.pbpTestReleaseServiceReads());
    await until(async()=>(await stored()).bookmarkServiceActive==='linkding','the last pick did not switch back');
    // Give a queued note the time to move the radios, then read the settled page.
    await options.waitForTimeout(300);
    assert.deepEqual(await stored(),{bookmarkService:'linkding',bookmarkServiceActive:'linkding'},'the last pick did not stay on this device');
    assert.equal(await options.evaluate(()=>document.querySelector('input[name="bookmark-service"]:checked')?.value),'linkding','the radios left the last pick');
    assert(await options.locator('#connect-linkding').isVisible(),'the linkding form is hidden after picking it');
    assert(await options.locator('#connect-karakeep').isHidden(),'the Karakeep form is still shown after leaving it');
    await options.close();
    console.log('settings: going to a connected service and straight back keeps the last pick');
  });
  await block('settings connection state and copy',['karakeep','linkding'],async()=>{
    // A reopened page shows the stored connection, a failed Connect does not
    // read as "no problems", the address field is marked for a web-page answer,
    // and the dynamic lines follow a language that arrives after first paint.
    const en=JSON.parse(readFileSync(new URL('../_locales/en/messages.json',import.meta.url),'utf8'));
    const zh=JSON.parse(readFileSync(new URL('../_locales/zh_CN/messages.json',import.meta.url),'utf8'));
    const host=new URL(origin).host;
    const options=await openOptions();
    // The page's init ends by scheduling the first overview render; pick the radio only after it, or the change handler runs before the page is wired.
    const initialised=()=>options.waitForFunction(()=>document.getElementById('opt-linkding-url').value!==''&&document.querySelector('#connection-health .connection-health-row'));
    await initialised();
    const pick=service=>options.evaluate(service=>{const radio=document.querySelector('input[name="bookmark-service"][value="'+service+'"]');radio.checked=true;radio.dispatchEvent(new Event('change',{bubbles:true}));},service);
    await pick('linkding');
    const status=options.locator('#connect-linkding-status');
    const rowState=()=>options.evaluate(()=>document.querySelector('#connection-health .connection-health-state')?.textContent||'');
    await status.filter({hasText:'Connected to '+host}).waitFor({timeout:10000}).catch(async error=>{console.error({status:await status.textContent()});throw error;});
    assert(await options.locator('#connect-linkding-status.ok').count(),'reopened connected status is not in the ok state');
    // Subheadings name the service whose fields follow.
    assert.equal((await options.locator('#bookmark-linkding-heading').textContent()).trim(),'linkding connection');
    assert(await options.locator('#bookmark-linkding-heading').isVisible());
    await pick('karakeep');
    assert.equal((await options.locator('#bookmark-karakeep-heading').textContent()).trim(),'Karakeep connection');
    assert(await options.locator('#bookmark-karakeep-heading').isVisible()&&await options.locator('#bookmark-linkding-heading').isHidden());
    await pick('linkding');
    assert(await options.locator('#linkding-sharing-hint').isVisible(),'sharing hint is hidden while linkding is connected');
    await until(async()=>(await rowState())===en.connectionConnected.message,'overview shows linkding connected');
    // Language arriving after first paint: dynamic lines are redrawn.
    try{
      await options.evaluate(async()=>{await chrome.storage.local.set({optLang:'zh_CN'});await _refreshI18nAsync();});
      await status.filter({hasText:'已连接到 '+host}).waitFor({timeout:10000}).catch(async error=>{console.error({status:await status.textContent()});throw error;});
      await until(async()=>(await rowState())===zh.connectionConnected.message,'overview redrawn in the new language');
    }finally{
      await options.evaluate(async()=>{await chrome.storage.local.set({optLang:'en'});await _refreshI18nAsync();});
    }
    await status.filter({hasText:'Connected to '+host}).waitFor({timeout:10000});
    // A web-page answer marks the address; the previous connection stays and the overview says so.
    await options.locator('#opt-linkding-url').fill(origin+'/probe/notfound/');
    await options.locator('#connect-linkding').click();
    await status.filter({hasText:en.bookmarkErrNotApi.message}).waitFor({timeout:10000});
    assert.equal(await options.locator('#opt-linkding-url').getAttribute('aria-invalid'),'true','not_api did not mark the address field');
    assert.notEqual(await options.locator('#opt-linkding-token').getAttribute('aria-invalid'),'true');
    await until(async()=>(await rowState())===en.connectionPreviousStillActive.message,'overview does not say the previous connection is still in use');
    assert(!(await options.locator('#connection-overview-state').textContent()).includes(en.connectionSummaryNoIssues.message),'overview header claims no problems after a failed Connect');
    await options.locator('#opt-linkding-url').fill(origin+'/linkding/');
    assert.notEqual(await options.locator('#opt-linkding-url').getAttribute('aria-invalid'),'true','editing did not clear the address mark');
    await until(async()=>(await rowState())===en.connectionConnected.message,'overview did not return once the form matched the saved connection');
    // A gateway redirect points at the gateway: the address stays unmarked.
    // Earlier blocks may have left a Cloudflare gateway on the saved connection, which the fixture's redirect does not apply to.
    await options.evaluate(()=>{const select=document.getElementById('opt-linkding-gateway');select.value='none';select.dispatchEvent(new Event('change',{bubbles:true}));});
    gate.linkding=true;
    try{
      await options.locator('#connect-linkding').click();
      await status.filter({hasText:en.bookmarkErrGatewayRedirect.message}).waitFor({timeout:10000});
      assert.notEqual(await options.locator('#opt-linkding-url').getAttribute('aria-invalid'),'true','gateway_redirect marked the address field');
    }finally{gate.linkding=false;}
    // Not connected: no sharing hint and no status after a reload.
    await options.evaluate(()=>pbpBookmarkDisconnect('linkding'));
    await options.reload();
    await initialised();
    await pick('linkding');
    await new Promise(r=>setTimeout(r,500));
    assert(await options.locator('#linkding-sharing-hint').isHidden(),'sharing hint shows while linkding is not connected');
    assert.equal((await status.textContent()).trim(),'','a disconnected service shows a status after reload');
    await options.close();
    console.log('settings connection state: reopened status, subheadings, sharing hint, address mark, overview and language redraw passed');
  });
  await block('settings DeepSeek extra guide and tool credentials',[],async()=>{
    await worker.evaluate(async()=>{
      await chrome.storage.local.remove(['deepseekApiKey']);
      await chrome.storage.sync.remove(['deepseekApiKey']);
      await chrome.storage.local.set({aiProvider:'gemini'});
    });
    const options=await ctx.newPage();
    try{
      await gotoOptions(options,'#ai');
      await options.waitForFunction(()=>document.getElementById('panel-ai')?.classList.contains('active')&&document.getElementById('opt-ai-provider')?.value==='gemini'&&document.querySelector('#connection-health .connection-health-row'));
      const guide=options.locator('#deepseek-extra-guide');
      const toolsDet=options.locator('#deepseek-tools-credentials');
      const toolsInput=options.locator('#opt-deepseek-tools-key');
      assert(await guide.isVisible(),'#deepseek-extra-guide should show on AI Providers when no DeepSeek key is saved and Gemini is selected');
      assert.equal(await options.locator('#deepseek-tools-credentials').evaluate(el=>el.open),false,'#deepseek-tools-credentials starts closed');

      // Clicking "Add DeepSeek key" expands #deepseek-tools-credentials and focuses #opt-deepseek-tools-key without switching #opt-ai-provider.
      await options.locator('#deepseek-extra-guide-btn').click();
      await until(()=>options.evaluate(()=>document.getElementById('deepseek-tools-credentials')?.open===true&&document.activeElement?.id==='opt-deepseek-tools-key'),'#deepseek-extra-guide-btn opens tool credentials and focuses #opt-deepseek-tools-key');
      assert.equal(await options.locator('#opt-ai-provider').inputValue(),'gemini','#deepseek-extra-guide-btn must not switch the selected AI provider');
      assert(await options.locator('#hint-deepseek-tools-key').isVisible(),'#hint-deepseek-tools-key must be visible immediately when tool credentials open');

      // Typing a key does not collapse #deepseek-extra-guide synchronously on first keystroke, then auto-collapses once auto-save completes.
      await toolsInput.fill('sk-ds-guide-test');
      assert(await guide.isVisible(),'#deepseek-extra-guide must not jump away before debounced save completes');
      await until(async()=>await guide.isHidden(),'#deepseek-extra-guide auto-collapses once deepseekApiKey saves');

      // Clearing the key and saving restores #deepseek-extra-guide; external storage updates still sync #deepseek-extra-guide even while #opt-deepseek-tools-key holds focus.
      await toolsInput.fill('');
      await until(async()=>await guide.isVisible(),'clearing deepseekApiKey brings #deepseek-extra-guide back');
      await options.bringToFront();
      await toolsInput.focus();
      await worker.evaluate(()=>persistSettings({deepseekApiKey:obfuscateKey('sk-ds-external-while-focused')}));
      await until(async()=>await guide.isHidden(),'external save collapses #deepseek-extra-guide even while #opt-deepseek-tools-key is focused');
      assert.equal(await toolsInput.inputValue(),'','focused #opt-deepseek-tools-key is not overwritten by external refill');
      assert(await guide.evaluate(el=>el.hasAttribute('data-search-skip')),'collapsed guide carries data-search-skip');
      await worker.evaluate(()=>persistSettings({deepseekApiKey:''}));
      await until(async()=>await guide.isVisible(),'external clear restores #deepseek-extra-guide even while #opt-deepseek-tools-key is focused');
      assert.equal(await guide.evaluate(el=>el.hasAttribute('data-search-skip')),false,'restored guide drops data-search-skip');

      // Switching to DeepSeek hides both the top guide and bottom tools disclosure while showing #hint-deepseek-key.
      await options.evaluate(()=>{const sel=document.getElementById('opt-ai-provider');sel.value='deepseek';sel.dispatchEvent(new Event('change',{bubbles:true}));});
      assert(await guide.isHidden(),'#deepseek-extra-guide hides when #fields-deepseek is already shown');
      assert(await toolsDet.isHidden(),'#deepseek-tools-credentials hides when DeepSeek is the active provider');
      assert(await options.locator('#hint-deepseek-key').isVisible(),'#hint-deepseek-key is always visible inside #fields-deepseek');
    }finally{
      await options.close();
      await worker.evaluate(async()=>{
        await chrome.storage.local.remove(['deepseekApiKey']);
        await chrome.storage.sync.remove(['deepseekApiKey']);
        await chrome.storage.local.set({aiProvider:'gemini'});
      });
    }
    console.log('settings DeepSeek extra guide: top guide visibility, non-destructive jump, save collapse, and provider switch passed');
  });
  assert.equal(errors.length,0,errors.join('\n'));
  assert(requests.every(r=>r.service==='linkding'||r.service==='karakeep'));
  assert.equal(blockIndex,BLOCKS.length,'a runtime block is missing from the script');
  console.log('bookmark service runtime smoke passed; synthetic loopback APIs only');
  if(filterNote)console.log(filterNote);
}finally{
  try { await ctx?.close(); }
  finally {
    if (server.listening) await new Promise(r => server.close(r));
    cleanupProfile();
  }
}
