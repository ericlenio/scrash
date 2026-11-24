import {spawn, spawnSync} from 'child_process';
import http from 'http';
import os from 'os';
import zlib from 'zlib';
import {default as fs,promises as fsPromises} from 'fs';
import crypto from 'crypto';
import net from 'net';
import path from 'path';
import readline from 'readline';
import { pipeline } from 'stream';
//import pty from 'node-pty';
import ReadableString from './ReadableString.js';
import pkgjson from '../../../package.json' with {type: 'json'};


const SCR_HOME=process.env.SCR_HOME;
const SCR_ENV=process.env.SCR_ENV || process.env.npm_package_config_SCR_ENV;
const SCR_VERSION=pkgjson.version;
const SCR_PROFILE=process.env.SCR_PROFILE || process.env.npm_package_config_SCR_PROFILE;
const SCR_PROFILE_DIR=`${SCR_HOME}/profile/${SCR_PROFILE}`;
const SCR_APP_NAME=pkgjson.name;
const SCR_PORT_0=process.env.SCR_PORT_0;
const SCR_SSH_USER=process.env.SCR_SSH_USER;
const SCR_SSH_HOST=process.env.SCR_SSH_HOST;
const SCR_SSH_PORT=process.env.SCR_SSH_PORT;
const SCR_SSH_AUTH_SOCK=process.env.SCR_SSH_AUTH_SOCK;
// the aws profiles a remote shell may ask for credentials for. it goes into a
// script the far end evals, so only plain profile names get through
const SCR_AWS_REMOTE_PROFILES=(process.env.SCR_AWS_REMOTE_PROFILES || '')
  .split(/\s+/).filter(p=>/^[A-Za-z0-9_.-]+$/.test(p)).join(' ');
// the longest a remote aws command can go on getting credentials, however
// actively it uses them (seconds); see sendAwsCredentials
const SCR_AWS_REMOTE_MAX=parseInt(process.env.SCR_AWS_REMOTE_MAX,10) || 86400;
// the aws cli starts asking for new credentials when the ones it has have less
// than 15 minutes left, and will not use them at all with less than 10. mint new
// ones once a cached set is down to AWS_REFRESH_MARGIN_MS, but go on handing out
// the old set meanwhile while it has more than AWS_USABLE_MS: the aws cli gives
// up on a request to us after 2 seconds, which an STS call can take
const AWS_REFRESH_MARGIN_MS=20*60*1000;
const AWS_USABLE_MS=11*60*1000;

// failed-auth rate limiter: once more than AUTH_FAIL_MAX auth failures occur
// within AUTH_FAIL_WINDOW_MS, further FAILING requests are rejected cheaply
// (no stack-trace/logging). Successful (validly-signed) requests are never
// affected, so a flood of bad requests cannot starve a legitimate client.
const AUTH_FAIL_MAX = 20;
const AUTH_FAIL_WINDOW_MS = 10000;

// #alert puts a message on the status line of attached screen displays; do not
// do that more than once per this interval
const ALERT_MIN_INTERVAL_MS = 10000;

const E_OS_PROG_ENUM={
  COPY:{
    //linux:["clipit"],
    linux:["xclip","-i","-selection","clipboard"],
    darwin:["pbcopy"],
    openbsd:["/usr/local/bin/xclip","-i","-selection","clipboard"],
  },
  PASTE:{
    //linux:["clipit","-c"],
    linux:["xclip","-o","-selection","clipboard"],
    darwin:["pbpaste"],
    openbsd:["/usr/local/bin/xclip","-o","-selection","clipboard"],
  },
  OPEN:{
    linux:["xdg-open"],
    darwin:["open"],
    openbsd:["/usr/local/bin/xdg-open"],
  },
};

class Server extends http.Server {
  //#shellScript='';
  #usedNonces = new Set();
  #shellFunctions={};
  #authFailures = [];      // timestamps (ms) of recent auth failures
  #authThrottled = false;  // whether failure responses are currently throttled
  #lastAlert = 0;          // when #alert last reached the screen status line
  // remote aws requests the local user has approved: "<sid> <args64>" -> when
  // the approval runs out (ms). see getAwsToken
  #awsGrants = new Map();
  // credentials minted for an approved "<sid> <args64>", shared by every token
  // issued for it: {creds, expires, pending}
  #awsCreds = new Map();
  // sha256 of each live token -> {grantKey, profile, ttl, created, lastUsed}
  #awsTokens = new Map();

  init({port}) {
    console.error(`starting Server.js v${SCR_VERSION}, configuration: ${SCR_ENV}, profile: ${SCR_PROFILE}`);
    this.once('listening',()=>console.error("listening on port:",this.address().port));
    this.on('request',(req,res)=>this.onRequest(req,res));
    this.on('connect',(req,socket,head)=>this.onConnect(req,socket,head));
    // the sshd host key is not read at startup any more: a shell reaching back
    // here goes through -ssh-proxy-connect, which authenticates the far end of the
    // tunnel from the signature on the CONNECT response (see onConnect), so nothing
    // needs a copy of that key. it also means ssh-keyscan failing no longer stops
    // the server from starting
    return this.loadBashFunctions().then(()=>new Promise(resolve=>this.listen(port,'127.0.0.1',resolve)));
  }

  onRequest(req,res) {
    req.on('error',e=>this.sendErrorResponse(res,e));
    res.on('error',e=>this.sendErrorResponse(res,e));
    // the one request that is not signed: it comes from the aws cli itself,
    // which can only send a fixed Authorization header. see sendAwsCredentials
    if (req.url && new URL(req.url,'http://127.0.0.1').pathname==="/scr-aws-credentials") {
      return this.sendAwsCredentials(req,res)
        .catch(e=>this.sendErrorResponse(res,e,e.statusCode||401));
    }
    this.authorizeRequest(req).then(()=>{
      const url=new URL(req.url,`http://${req.headers.host || '127.0.0.1'}`);
      const accepts=req.headers.accept
        ? req.headers.accept.split(/,\s*/)
        : ["text/plain"];
      switch(url.pathname) {
        case "/scr-about":
          for (const accept of accepts) {
            switch(accept) {
              case 'text/json':
                res.setHeader('Content-Type',accept);
                return res.end(`{"appName":"${SCR_APP_NAME}","version":"${SCR_VERSION}","configuration":"${SCR_ENV}","profile":"${SCR_PROFILE}"}\n`);
            }
          }
          res.setHeader('Content-Type',accepts[0]);
          return res.end(`${SCR_APP_NAME} ${SCR_VERSION}, configuration ${SCR_ENV}, profile ${SCR_PROFILE}\n`);
        case "/scr-get-bash-functions":
          return this.getBashFunctions(url,res,req);
        case "/scr-set-clipboard":
          return this.setClipboardFromRequest(req,res);
        case "/scr-get-clipboard":
          return this.sendClipboard(req,res);
        //case "/scr-get-vimrc":
          //return this.getVimrc(req,res);
        case "/scr-hello-world":
          return res.end("hello world\n");
        case "/scr-shutdown":
          return this.shutdown(res);
        //case "/scr-upload-file":
          //return this.uploadFile(req,res);
        case "/scr-get-password":
          return this.getPassword(url,req,res);
        case "/scr-get-aws-token":
          return this.getAwsToken(url,req,res);
        default:
          res.statusCode=404;
      }
      res.end();
    }).catch(e=>this.sendErrorResponse(res,e,e.statusCode||401));
  }

  randomString(length=4) {
    let result='';
    const characters='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789~!@#$%^&*()-_=+;:,<.>/?\'"\\';
    const charactersLength = characters.length;
    for (let i=0;i<length;i++) {
      result+=characters.charAt(Math.floor(Math.random() * charactersLength));
    }
    return result;
  }

  authorizeRequest(req) {
    try {
      this.#verifyAuth(req);
      return Promise.resolve();
    } catch (e) {
      if (this.#recordAuthFailure(Date.now())) {
        // in a burst of auth failures: reject cheaply and let sendErrorResponse
        // skip the stack-trace/logging. Valid requests never reach here, so this
        // cannot starve a legitimate client.
        e.statusCode = 429;
        e.quiet = true;
      }
      return Promise.reject(e);
    }
  }

  #verifyAuth(req) {
    const authHeader = req.headers['authorization'];
    const seed = process.env.SCR_SEED;

    if (!authHeader || !seed) {
      throw new Error("Unauthorized: missing Authorization header or SCR_SEED");
    }

    // k= is the session key id: absent means the request was signed with
    // SCR_SEED itself (a shell on this machine), otherwise it names the chain of
    // session ids the signing key was derived through (see #sessionKey). the
    // segment shape and chain depth are pinned here so a malformed or absurdly
    // deep id is rejected before we derive anything
    const match = authHeader.match(/^SCRASH-HMAC (?:k=([a-f0-9]{16}(?:\.[a-f0-9]{16}){0,7}),)?t=(\d+),n=([a-f0-9]+),s=([a-f0-9]+)$/i);
    if (!match) {
      throw new Error("Unauthorized: invalid Authorization header format");
    }

    const [, sid, timestampStr, nonce, signature] = match;
    const timestamp = parseInt(timestampStr, 10);

    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - timestamp) > 300) {
      throw new Error("Unauthorized: expired timestamp");
    }

    const basePath = (req.url && req.url.startsWith('/')) ? new URL(req.url, 'https://127.0.0.1').pathname : req.url;
    const method = req.method || 'GET';
    const stringToSign = `${method}:${basePath}:${timestamp}:${nonce}`;
    const key = this.#sessionKey(sid);
    const expectedSig = crypto.createHmac('sha256', key).update(stringToSign).digest('hex');

    const expectedBuf = Buffer.from(expectedSig, 'hex');
    const providedBuf = Buffer.from(signature, 'hex');
    if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
      throw new Error("Unauthorized: invalid signature");
    }

    // the replay check comes after the signature check on purpose: a replayed
    // nonce with a *valid* signature means somebody other than the signer is
    // using its credential, which is worth shouting about, whereas a replayed
    // nonce with a bad signature is just noise. costs one HMAC on garbage
    // requests, and the failure throttle already covers floods
    if (this.#usedNonces.has(nonce)) {
      this.#alert(`credential replayed on ${basePath} (session=${sid || 'local'})`,
        `nonce ${nonce} was signed validly and used twice: whoever signed it is not the only holder of that key`);
      throw new Error("Unauthorized: replayed nonce");
    }

    this.#usedNonces.add(nonce);
    setTimeout(() => this.#usedNonces.delete(nonce), 300000);
    // key/sid are kept for #responseKey and getBashFunctions: both hand back
    // something derived from the key this request was verified with, so the
    // client can reproduce it without another secret
    req.scrAuth={timestamp,nonce,sid,key};
  }

  /**
   * key that a request signed with session id path <sid> must have used. derived
   * from SCR_SEED by folding one HMAC per session id, so a remote shell can mint
   * a child key for the next ssh hop locally (from the key it already holds) and
   * this side can re-derive it from the id alone -- no shared table, no round
   * trip, and a deeper key cannot be used to forge a shallower one.
   *
   * @param {string} [sid] - dot-separated session id path; empty/undefined for
   * the master key
   *
   * @return {string} hex key
   */
  #sessionKey(sid) {
    let key=process.env.SCR_SEED;
    if (!sid) {
      return key;
    }
    for (const segment of sid.split('.')) {
      key=crypto.createHmac('sha256',key).update(`session:${segment}`).digest('hex');
    }
    return key;
  }

  /**
   * report something the user needs to see now. the server log scrolls past in
   * its own window and a status line message is gone with the next keystroke, so
   * open a window for it: -alert-window waits for a keypress before it exits, and
   * screen closes a window when its command exits, so the window (and its entry
   * in the window list) stays until it is acknowledged. -M turns on monitoring so
   * the window is flagged as having activity even if it does not take focus, and
   * the wall message is the immediate pointer to it.
   *
   * rate limited so a flood cannot open a window per request, and skipped under
   * the test configuration, where the suite replays a nonce on purpose and must
   * not write into a live session.
   *
   * @param {string} msg - short form: status line and window heading
   *
   * @param {string} [detail] - the rest, shown in the window and logged
   */
  #alert(msg,detail) {
    console.error(`${SCR_APP_NAME}: ALERT: ${msg}${detail ? ` -- ${detail}` : ''}`);
    const now=Date.now();
    if (SCR_ENV==='test' || now-this.#lastAlert < ALERT_MIN_INTERVAL_MS) {
      return;
    }
    this.#lastAlert=now;
    // request data reaches these strings and they are about to be written to a
    // terminal, so keep them to printable ASCII and bounded in length (same
    // reason -pw-confirm strips its label)
    const forTerminal=s=>String(s || '').replace(/[^\x20-\x7e]/g,'?').slice(0,200);
    // -alert-window is an exported localhost function, available in the new
    // window like every other scrash function (the same bash -c '"$@"' idiom
    // -pw-confirm uses to run its dialog)
    spawn("/usr/bin/env",["screen","-X","screen","-M","-t","scrash-ALERT",
      "bash","-c",'"$@"',"--","-alert-window",forTerminal(msg),forTerminal(detail)],{stdio:'ignore'})
      .on('error',e=>console.error("alert: could not open a screen window:",e.toString()));
    spawn("/usr/bin/env",["screen","-X","wall",
      `${SCR_APP_NAME}: ${msg} -- see the scrash-ALERT window`],{stdio:'ignore'})
      .on('error',()=>{});
  }

  /**
   * per-request key used to sign a response body. derived from the key the
   * request was verified with plus its timestamp/nonce, so the client can
   * pre-compute it locally and carry it in a remote command line without
   * carrying the signing key itself: the derived key cannot sign requests and is
   * scoped to one nonce.
   *
   * @param {http.IncomingMessage} req - a request that passed #verifyAuth
   *
   * @return {string} hex key
   */
  #responseKey(req) {
    const {timestamp,nonce,key}=req.scrAuth;
    return crypto.createHmac('sha256',key)
      .update(`response:${timestamp}:${nonce}`).digest('hex');
  }

  /**
   * signature for a response body the client has to be able to trust (see
   * -ws-signed). it goes out as the first line of the body rather than a header
   * so the client can verify it with nothing but curl and openssl. trailing
   * newlines are stripped because the client reads the body through command
   * substitution, which strips them too
   *
   * @param {http.IncomingMessage} req - a request that passed #verifyAuth
   *
   * @param {string} body
   *
   * @return {string} hex signature
   */
  #bodySignature(req,body) {
    return crypto.createHmac('sha256',this.#responseKey(req))
      .update(body.replace(/\n+$/,'')).digest('hex');
  }

  // record an auth failure at time `now` (ms); returns true if failures within
  // the sliding window now exceed AUTH_FAIL_MAX (i.e. responses are throttled)
  #recordAuthFailure(now) {
    const cutoff = now - AUTH_FAIL_WINDOW_MS;
    const failures = this.#authFailures;
    while (failures.length && failures[0] < cutoff) {
      failures.shift();
    }
    if (failures.length > AUTH_FAIL_MAX) {
      // already over the threshold: stop growing the array (bounded memory)
      if (!this.#authThrottled) {
        this.#authThrottled = true;
        console.error(`authorizeRequest: >${AUTH_FAIL_MAX} auth failures within ${AUTH_FAIL_WINDOW_MS}ms; throttling failure responses`);
      }
      return true;
    }
    this.#authThrottled = false;
    failures.push(now);
    return false;
  }

  onConnect(req,socket,head) {
    socket.pause();
    console.log("onConnect:",req.url);
    const response={
      statusCode:200,
      statusMessage:{
        "200":"OK",
        "401":"Unauthorized",
        "404":"Not Found",
        "429":"Too Many Requests",
        "500":"Internal Error",
      },
      statusLine:()=>`HTTP/1.0 ${response.statusCode} ${SCR_APP_NAME} ${response.statusMessage[response.statusCode]}`,
      headers:[],
      // each header gets its own CRLF and the blank line that ends them is added
      // here: with headers this used to run them together with the terminator and
      // leave the client reading for a line that never came
      toString:()=>response.statusLine()+"\r\n"+response.headers.map(h=>`${h}\r\n`).join("")+"\r\n",
      send:cb=>socket.write(response.toString(),cb),
    };
    this.authorizeRequest(req).then(()=>{
      socket.on('error',e=>console.error("onConnect socket:",e));
      if (head) {
        socket.unshift(head);
      }
      // prove to the client that it is talking to us. what answers on the port a
      // remote shell CONNECTs to is a forwarded port on that host's loopback, and
      // any local user there could be listening on it instead of us -- nothing
      // else in this exchange rules that out, since an impostor can reply 200 as
      // easily as we can. signed with the response key for this request (see
      // #responseKey), so it is bound to its timestamp and nonce and a value from
      // an earlier connection is no use. the Authorization header the impostor
      // just saw is a different signature and does not yield this one
      response.headers.push(`X-Scrash-Response: ${crypto.createHmac('sha256',this.#responseKey(req))
        .update(req.url).digest('hex')}`);
      switch(req.url) {
        case `${SCR_SSH_HOST}:${SCR_SSH_PORT}`:
          const m=req.url.match(/^([-\.\w]+):(\d+)$/);
          const sshHost=m[1];
          const sshPort=m[2];
          return this.onSshConnect(req,response,sshHost,sshPort);
        //case "localhost:1234":
          //return this.onFileUpload(req,socket,response);
        case "SCR_SSH_AUTH_SOCK_REQUEST":
          return this.onSshAuthSockConnect(req,response);
        default:
          response.statusCode=404;
          response.send(()=>socket.destroy());
      }
    },err=>{
      if (!err.quiet) console.error("onConnect auth failure:",err.toString());
      response.statusCode=err.statusCode||401;
      response.send(()=>socket.destroy());
    }).catch(err=>{
      console.error("onConnect server error:",err.toString());
      response.statusCode=500;
      response.send(()=>socket.destroy());
    });
  }
  
  onSshConnect(req,response,sshHost,sshPort) {
    const socket=new net.Socket();
    let isCleanedUp=false;
    const cleanup=()=>{
      if (isCleanedUp) return;
      isCleanedUp=true;
      socket.destroy();
      req.socket.destroy();
    };

    socket.on('error',e=>{
      console.error("onSshConnect socket: "+e);
      response.statusCode=500;
      response.send(cleanup);
    });
    req.socket.on('error',e=>{
      console.error("onSshConnect req.socket: "+e);
      cleanup();
    });

    socket.connect(sshPort,sshHost,()=>{
      response.send(()=>{
        req.socket.resume();
        // wait for client to send banner before responding, else on slow
        // connection it might miss the banner being sent from this side
        req.socket.once('data',data=>{
          req.socket.unshift(data);
          pipeline(socket, req.socket, err => err && cleanup());
          pipeline(req.socket, socket, err => err && cleanup());
        });
      });
    });

    socket.on('close',cleanup);
    req.socket.on('close',cleanup);
  }

  getOsProgram(progtype) {
    const platform=os.platform();
    if (typeof(progtype)=="string") {
      return E_OS_PROG_ENUM[progtype][platform];
    } else {
      return progtype[platform];
    }
  }

  loadBashFunctions() {
    return new Promise(resolve=>{
      let bytes=0;
      readline.createInterface({input:process.stdin}).on('line',line=>{
        const m=line.split(':');
        if (!m) {
          const e=new Error("invalid line in loadBashFunctions");
          throw e;
        }
        const funcName=m[0];
        const funcDef64=m[1];
        const funcDef=Buffer.from(funcDef64,'base64').toString();
        this.#shellFunctions[funcName]=funcDef;
        bytes+=funcDef.length;
      }).on('close',()=>{
        console.log("loaded",Object.keys(this.#shellFunctions).length,"bash functions,",bytes,"bytes");
        resolve();
      });
    });
  }

  getBashFunctions(url,res,req) {
    return new Promise((resolve,reject)=>{
      for (let param of ['platform','hostname','ssh_level','start']) {
        if (!url.searchParams.has(param)) {
          const e=new Error(`getBashFunctions: missing parameter: ${param}`);
          return reject(e);
        }
      }
      // buffer the script rather than streaming it: we have to sign the whole
      // body before the first byte goes out (see below)
      const parts=[];
      const write=s=>parts.push(s);
      const platform=url.searchParams.get('platform').toLowerCase();
      const hostname=url.searchParams.get('hostname').toLowerCase();
      const sshLevel=url.searchParams.get('ssh_level');
      const start=url.searchParams.get('start');
      this.sendFunctions(write,platform,hostname);
      if (start) {
        write(`export `);
        write(`SCR_PORT=${url.port} `);
        write(`SCR_PORT_0=${SCR_PORT_0} `);
        // hand back the key this request was signed with, not SCR_SEED. for a
        // boot that came through -shell-boot-string that is a session key the
        // caller derived itself, so a shell on the far end can sign and can mint
        // child keys for further hops, but never holds the master seed: stealing
        // it costs one session rather than every session on every host
        write(`SCR_SEED="${req.scrAuth.key}" `);
        write(`SCR_SID=${req.scrAuth.sid || ''} `);
        write(`SCR_ENV=${SCR_ENV} `);
        write(`SCR_VERSION=${SCR_VERSION} `);
        write(`SCR_SSH_USER=${SCR_SSH_USER} `);
        write(`SCR_SSH_HOST=${SCR_SSH_HOST} `);
        write(`SCR_SSH_PORT=${SCR_SSH_PORT} `);
        write(`SCR_SSH_LEVEL=${sshLevel ? sshLevel : 0} `);
        // so the aws() wrapper knows which profiles are ours to handle and can
        // leave every other aws command alone. names only; whether a request is
        // allowed is still decided here, by -aws-localhost
        write(`SCR_AWS_REMOTE_PROFILES="${SCR_AWS_REMOTE_PROFILES}" `);
        write(`\n`);
        write(`-shell-init -s ${start}\n`);
      }
      const body=parts.join('');
      // the client evals this script, so it has to be able to tell that the
      // script came from us and not from whatever else answered on that port
      const sig=this.#bodySignature(req,body);
      const gz=zlib.createGzip({level:zlib.constants.Z_MAX_LEVEL});
      gz.on('error',reject);
      res.setHeader('Content-Encoding','gzip');
      res.setHeader('Content-Type','application/x-shellscript');
      gz.pipe(res);
      gz.write(`#SCRASH-RESP-SIG=${sig}\n`);
      gz.write(body);
      console.log("getBashFunctions: sent",body.length,"bytes to session",req.scrAuth.sid || 'local');
      gz.end(resolve);
    });
  }

  /**
   * send bash functions over the wire to HTTP client; filter which functions
   * get sent based on HTTP client OS platform and/or host name
   *
   * @param {function} write - writes to gzip stream
   *
   * @param {string} platform - the lowercased <code>uname</code> value from the http client
   *
   * @param {string} hostname - the lowercased <code>hostname</code> value from the http client
   */
  sendFunctions(write,platform,hostname) {
    const localFuncs=process.env.SCR_LOCALHOST_FUNCS.split(/\s+/);
    const platformRegex=/^-(darwin|linux|openbsd|freebsd)-/;
    const rcfileRegex=/^-(?:bashrc|screenrc|vimrc|psqlrc)-(.+)$/;
    for (let funcName of Object.keys(this.#shellFunctions)) {
      if (localFuncs.includes(funcName)) {
        continue;
      }
      if (platformRegex.test(funcName)) {
        const funcPlatform=funcName.match(platformRegex)[1];
        if (funcPlatform!==platform) {
          console.log("sendFunctions:skip:",platform,funcPlatform,funcName);
          continue;
        }
      }
      if (rcfileRegex.test(funcName)) {
        const rcfileHostname=funcName.match(rcfileRegex)[1];
        if (rcfileHostname!==hostname) {
          continue;
        }
      }
      write(this.#shellFunctions[funcName]);
    }
  }

  getUserRcFile(rcfile) {
    return fsPromises.readFile(`${SCR_PROFILE_DIR}/${rcfile}`,'utf8');
  }

  getVimPluginFile(plugin) {
    return fsPromises.readFile(`${SCR_HOME}/src/vim/${plugin}.vim`,'utf8');
  }

  setClipboardFromRequest(req,res) {
    const url=new URL(req.url,`https://${req.headers.host || '127.0.0.1'}`);
    const stripTrailingReturn=url.searchParams.get('stripTrailingReturn');
    let streamPromise=Promise.resolve(req);
    if (stripTrailingReturn==="1") {
      streamPromise=new Promise((resolve,reject)=>{
        let reqData='';
        req.on('error',e=>reject(e));
        req.on('data',data=>reqData+=data);
        req.on('end',()=>resolve(new ReadableString(reqData.trim())));
      });
    }
    return streamPromise.then(stream=>this.setClipboard(stream))
      .then(()=>res.end());
  }

  getClipboard() {
    return new Promise((resolve,reject)=>{
      let clipboard='';
      const paste_prog=this.getOsProgram(E_OS_PROG_ENUM.PASTE);
      const p=spawn(paste_prog[0],paste_prog.slice(1),
        {stdio:['ignore','pipe',process.stderr]});
      p.on("error",reject);
      p.stdout.on('data',buf=>clipboard+=buf);
      p.stdout.on('end',()=>resolve(clipboard));
    });
  }

  setClipboard(stream) {
    return new Promise((resolve,reject)=>{
      const cp_prog=this.getOsProgram(E_OS_PROG_ENUM.COPY);
      const p=spawn(cp_prog[0],cp_prog.slice(1),{stdio:['pipe','ignore',process.stderr]});
      let numBytes=0;
      stream.on('data',buf=>numBytes+=buf.length);
      stream.pipe(p.stdin);
      p.on("error",e=>{
        console.error("setClipboard:"+e);
        reject(e);
      });
      p.on('exit',(rc,signal)=>{
        if (rc===0) {
          console.log(`copied ${numBytes} bytes to clipboard`);
        } else {
          console.warn(`setClipboard: got rc=${rc}`);
        }
        resolve();
      });
    });
  }

  createReadStream(s) {
    return new ReadableString(s);
  }

  sendClipboard(req,res) {
    return new Promise((resolve,reject)=>{
      const paste_prog=this.getOsProgram(E_OS_PROG_ENUM.PASTE);
      const p=spawn(paste_prog[0],paste_prog.slice(1),
        {stdio:['ignore','pipe',process.stderr]});
      p.on("error",reject);
      const gz=zlib.createGzip({level:zlib.constants.Z_MAX_LEVEL});
      res.setHeader('Content-Type','text/plain');
      res.setHeader('Content-Encoding','gzip');
      pipeline(p.stdout, gz, res, err => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  shutdown(res) {
    if (SCR_ENV==='test') {
      return new Promise(resolve=>{
        res.end(()=>{
          process.nextTick(()=>process.exit(0));
          resolve();
        });
      });
    }
    res.statusCode=401;
    const e=new Error("Unauthorized");
    return Promise.reject(e);
  }

  /**
   * handles an uploaded file from the client (using the <code>-download</code>
   * bash function)
   */
  /*
  uploadFile(req,res) {
    return new Promise((resolve,reject)=>{
      const filename=req.headers['x-file-name'];
      const md5=req.headers['x-file-md5'];
      if (!filename || !md5) {
        const e=new Error("uploadFile: missing headers");
        return reject(e);
      }
      if (! /^[- \+\.\w\(\)%]+$/.test(filename)) {
        const e=new Error("uploadFile: illegal filename");
        return reject(e);
      }
      const localPath=`/tmp/${path.basename(filename)}`;
      const hash=crypto.createHash('md5');
      const stream=fs.createWriteStream(localPath);
      let filesize=0;
      stream.on('error',e=>console.log("uploadFile stream:",e));
      stream.on('error',reject);
      req.on('error',e=>console.error("uploadFile req:",e));
      req.on('error',reject);
      req.on('data',buf=>{
        hash.update(buf,'utf8');
        stream.write(buf,'utf8');
        filesize+=buf.length;
      });
      req.on('end',()=>{
        const localMd5=hash.digest('hex').toLowerCase();
        if (md5===localMd5) {
          console.log("wrote file:",localPath,`(${filesize} bytes)`);
          res.end();
          return resolve();
        }
        const e=new Error(`uploadFile: md5 check failed for ${filename}`);
        reject(e);
      });
    });
  }
  */

  getPassword(url,req,res) {
    if (!url.searchParams.has('args64')) {
      res.statusCode=400;
      const e=new Error(`getPassword: missing parameter: args64`);
      return Promise.reject(e);
    }
    return new Promise((resolve,reject)=>{
      const args64=url.searchParams.get('args64');
      const p=spawn("/usr/bin/env",['bash','-c','"$@"','--','-pw-localhost','-A',args64],
        {stdio:['pipe','pipe',process.stderr]});
      p.on("error",reject);
      p.on('exit',(rc,signal)=>{
        if (rc>0) {
          res.statusCode=400;
          const e=new Error(`getPassword`);
          return reject(e);
        }
        res.end();
        resolve();
      });
      res.setHeader('Content-Type','text/plain');
      req.pipe(p.stdin);
      p.stdout.on('data',data=>res.write(data));
    });
  }

  /**
   * a token the aws() wrapper on a remote host hands to the aws cli, which then
   * gets its credentials from sendAwsCredentials for as long as it runs. the
   * aws cli refreshes credentials itself before they expire, so a command can
   * outlast any one set of them -- a large database dump streamed to S3 -- and
   * the remote never holds anything that outlives the command for long.
   *
   * the allowlist and the local approval are in -aws-localhost. the body is
   * signed: a token from somebody else's server would point the aws cli at
   * credentials for somebody else's account, and nothing would fail.
   */
  getAwsToken(url,req,res) {
    if (!url.searchParams.has('args64')) {
      res.statusCode=400;
      const e=new Error(`getAwsToken: missing parameter: args64`);
      return Promise.reject(e);
    }
    return new Promise((resolve,reject)=>{
      const args64=url.searchParams.get('args64');
      const sid=req.scrAuth.sid || 'local';
      // one approval covers a remote session for $SCR_AWS_REMOTE_TTL: a script
      // calls aws over and over, from pipelines and $(...), and should not ask
      // each time. keyed on the session id, which the signature on this request
      // proves, and on the exact request, so another profile or another session
      // (a further ssh hop has its own) is asked about separately. the window is
      // fixed from the approval and later requests do not extend it. this widens
      // nothing: whatever can sign as that session on the remote can read the
      // token of any aws command running there anyway
      const now=Date.now();
      const grantKey=`${sid} ${args64}`;
      this.#pruneAws(now);
      const granted=this.#awsGrants.has(grantKey);
      const p=spawn("/usr/bin/env",['bash','-c','"$@"','--','-aws-localhost','-A',args64],
        {stdio:['ignore','pipe',process.stderr],env:{...process.env,SCR_REMOTE_SID:sid,
          SCR_AWS_PREAPPROVED:granted ? '1' : ''}});
      const out=[];
      p.on("error",reject);
      p.stdout.on('data',data=>out.push(data));
      p.on('close',(rc,signal)=>{
        const lines=Buffer.concat(out).toString();
        const field=k=>(lines.match(new RegExp(`^${k}=(.*)$`,'m')) || [])[1];
        const profile=field('SCR_AWS_PROFILE');
        const ttl=parseInt(field('SCR_AWS_TTL'),10);
        if (rc!==0 || !profile || !ttl) {
          const e=new Error(`getAwsToken: refused for session ${sid}`);
          e.statusCode=403;
          return reject(e);
        }
        if (!granted) {
          // the window the user picked when approving (-aws-localhost), 1-9
          // hours, or the credential lifetime by default
          const grant=parseInt(field('SCR_AWS_GRANT'),10);
          const windowSecs=grant>0 && grant<=9*3600 ? grant : ttl;
          this.#awsGrants.set(grantKey,now+windowSecs*1000);
        }
        // have credentials ready before the aws cli asks, so that its first
        // request is answered at once (see AWS_USABLE_MS)
        const slot=this.#awsSlot(grantKey);
        const ready=slot.creds && slot.expires-Date.now() >= AWS_REFRESH_MARGIN_MS
          ? Promise.resolve()
          : this.#refreshAwsCredentials(slot,profile,ttl);
        ready.then(()=>{
          const token=crypto.randomBytes(32).toString('hex');
          this.#awsTokens.set(this.#sha256(token),{grantKey,profile,ttl,created:now,lastUsed:Date.now()});
          const body=`SCR_AWS_TOKEN=${token}\nAWS_DEFAULT_REGION=${field('AWS_DEFAULT_REGION') || ''}\n`;
          res.setHeader('Content-Type','text/plain');
          res.setHeader('Cache-Control','no-store');
          res.end(`#SCRASH-RESP-SIG=${this.#bodySignature(req,body)}\n${body}`);
          console.log("getAwsToken: issued a token to session",sid,granted ? "(already approved)" : "");
          resolve();
        },reject);
      });
    });
  }

  /**
   * credentials for the aws cli on a remote host, in the form it expects from a
   * container credentials endpoint (AWS_CONTAINER_CREDENTIALS_FULL_URI): it
   * sends the token from getAwsToken as its Authorization header, and comes back
   * by itself whenever what it has is close to expiring.
   *
   * this cannot be signed the way every other request is, because the aws cli
   * sends a fixed header. the token stands in: 256 random bits, kept here only
   * as a hash, good for one profile, and dead once its command has stopped
   * asking -- unused for twice the credential lifetime, which a running command
   * never is, since it refreshes well before then -- or SCR_AWS_REMOTE_MAX after
   * it was issued, however much it is used.
   *
   * every token for one approved session and profile shares one set of
   * credentials, minted again only when it is getting short, so a script's worth
   * of aws commands costs one STS call per credential lifetime
   */
  sendAwsCredentials(req,res) {
    const now=Date.now();
    const auth=req.headers['authorization'] || '';
    const hash=/^[a-f0-9]{64}$/.test(auth) ? this.#sha256(auth) : null;
    const token=hash && this.#awsTokens.get(hash);
    if (!token || now-token.lastUsed > token.ttl*2000 || now-token.created > SCR_AWS_REMOTE_MAX*1000) {
      if (token) this.#awsTokens.delete(hash);
      const e=new Error("sendAwsCredentials: no such token, or it has expired");
      e.statusCode=401;
      if (this.#recordAuthFailure(now)) {
        e.statusCode=429;
        e.quiet=true;
      }
      return Promise.reject(e);
    }
    token.lastUsed=now;
    const slot=this.#awsSlot(token.grantKey);
    const left=slot.creds ? slot.expires-now : 0;
    let ready=Promise.resolve();
    if (left < AWS_REFRESH_MARGIN_MS) {
      const minting=this.#refreshAwsCredentials(slot,token.profile,token.ttl);
      // what we have is still worth handing out: do that now, and the aws cli
      // will be back for the new set before it needs it
      if (left < AWS_USABLE_MS) ready=minting;
    }
    return ready.then(()=>{
      console.log("sendAwsCredentials: aws profile",token.profile,"credentials, good for",
        Math.round((slot.expires-Date.now())/60000),"more minutes");
      res.setHeader('Content-Type','application/json');
      res.setHeader('Cache-Control','no-store');
      res.end(JSON.stringify({...slot.creds,Expiration:new Date(slot.expires).toISOString()}));
    });
  }

  /**
   * STS session credentials for local aws profile <profile>, from
   * -aws-session-token. their expiry is taken from our own clock, a minute
   * short, rather than parsed out of what STS said
   *
   * @return {Promise<{creds:object,expires:number}>}
   */
  #mintAwsCredentials(profile,ttl) {
    return new Promise((resolve,reject)=>{
      const started=Date.now();
      const p=spawn("/usr/bin/env",['bash','-c','"$@"','--','-aws-session-token',profile,String(ttl)],
        {stdio:['ignore','pipe',process.stderr]});
      const out=[];
      p.on("error",reject);
      p.stdout.on('data',data=>out.push(data));
      p.on('close',rc=>{
        const lines=Buffer.concat(out).toString();
        const field=k=>(lines.match(new RegExp(`^${k}=(.*)$`,'m')) || [])[1];
        const creds={
          AccessKeyId:field('AWS_ACCESS_KEY_ID'),
          SecretAccessKey:field('AWS_SECRET_ACCESS_KEY'),
          Token:field('AWS_SESSION_TOKEN'),
        };
        if (rc!==0 || !creds.AccessKeyId || !creds.SecretAccessKey || !creds.Token) {
          const e=new Error(`mintAwsCredentials: could not get credentials for aws profile ${profile}`);
          e.statusCode=503;
          return reject(e);
        }
        console.log("mintAwsCredentials: minted credentials for aws profile",profile);
        resolve({creds,expires:started+ttl*1000-60000});
      });
    });
  }

  #awsSlot(grantKey) {
    let slot=this.#awsCreds.get(grantKey);
    if (!slot) {
      slot={};
      this.#awsCreds.set(grantKey,slot);
    }
    return slot;
  }

  // mint a new set of credentials into <slot>, unless that is already under way:
  // concurrent requests from several commands share one STS call. a failure is
  // logged here as well as returned, since a background refresh has nobody
  // waiting on it to report it
  #refreshAwsCredentials(slot,profile,ttl) {
    if (!slot.pending) {
      slot.pending=this.#mintAwsCredentials(profile,ttl)
        .then(minted=>{ Object.assign(slot,minted); })
        .finally(()=>{ slot.pending=null; });
      slot.pending.catch(e=>console.error(e.toString()));
    }
    return slot.pending;
  }

  // forget approvals, tokens and credentials nothing can use any more
  #pruneAws(now) {
    for (const [k,until] of this.#awsGrants) {
      if (until<=now) this.#awsGrants.delete(k);
    }
    const live=new Set();
    for (const [h,t] of this.#awsTokens) {
      if (now-t.lastUsed > t.ttl*2000 || now-t.created > SCR_AWS_REMOTE_MAX*1000) {
        this.#awsTokens.delete(h);
      } else {
        live.add(t.grantKey);
      }
    }
    for (const k of this.#awsCreds.keys()) {
      if (!live.has(k)) this.#awsCreds.delete(k);
    }
  }

  #sha256(s) {
    return crypto.createHash('sha256').update(s).digest('hex');
  }

  sendErrorResponse(res,e,statusCode=500) {
    if (typeof(e)=='string') {
      e=new Error(e);
    }
    // e.quiet is set by the failed-auth rate limiter to suppress the (relatively
    // expensive) stack capture + logging under a flood of bad requests
    if (!e.quiet) {
      // ignoring e.stack here, because it will not typically show the calling
      // method (which is what I really want); might want to switch to
      // async/await: https://mathiasbynens.be/notes/async-stack-traces
      const stackTrace={};
      Error.captureStackTrace(stackTrace);
      console.error(e.toString(),stackTrace.stack);
    }
    if (!res.headersSent) {
      res.statusCode=statusCode;
      res.statusMessage="something failed";
    }
    res.end();
  }

  onSshAuthSockConnect(req,response) {
    console.log("onSshAuthSockConnect");
    const socket=new net.Socket();
    let isCleanedUp=false;
    const cleanup=()=>{
      if (isCleanedUp) return;
      isCleanedUp=true;
      socket.destroy();
      req.socket.destroy();
    };

    socket.on('error',e=>{
      console.log("onSshAuthSockConnect socket: "+e);
      response.statusCode=500;
      response.send(cleanup);
    });
    req.socket.on('error',e=>{
      console.log("onSshAuthSockConnect req.socket: "+e);
      cleanup();
    });

    socket.connect(SCR_SSH_AUTH_SOCK,()=>{
      response.send(()=>{
        pipeline(socket, req.socket, err => err && cleanup());
        pipeline(req.socket, socket, err => err && cleanup());
      });
    });

    socket.on('close',cleanup);
    req.socket.on('close',cleanup);
  }
}

export default Server;
