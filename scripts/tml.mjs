#!/usr/bin/env node
// Build / run helper for the AgentBridge tModLoader mod (portable: no machine paths baked in).
//
//   node scripts/tml.mjs build [--tmodloader DIR] [--savedir DIR] [--mod DIR] [--install DIR]
//   node scripts/tml.mjs run   [--tmodloader DIR] [--savedir DIR]
//
// Resolution order: --flag, then env TMODLOADER_PATH / TMODLOADER_SAVEDIR, then common install locations.
// Requires tModLoader 1.4.5-dev (its bundled dotnet 10 is used for both compile and pack).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOD_DIR_DEFAULT = path.join(REPO, 'mod', 'AgentBridge145');
const MOD_NAME = 'AgentBridge145';
const DLL = path.join('bin', 'Release', `${MOD_NAME}.dll`);

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      out[k] = v;
    } else out._.push(a);
  }
  return out;
}

function steamLibraries() {
  const roots = [
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Steam', 'steamapps'),
    process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Steam', 'steamapps'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Steam', 'steamapps'),
  ].filter(Boolean);
  // Steam is often installed on another drive (D:\Steam, F:\SteamLibrary, ...).
  if (process.platform === 'win32') {
    for (let c = 67; c <= 90; c++) {
      const drive = `${String.fromCharCode(c)}:`;
      for (const sub of ['Steam', 'SteamLibrary']) {
        try {
          const p = path.join(`${drive}${path.sep}`, sub, 'steamapps');
          if (fs.existsSync(p)) roots.push(p);
        } catch {}
      }
    }
  }
  const libs = [];
  for (const root of roots) {
    libs.push(root);
    const vdf = path.join(root, 'libraryfolders.vdf');
    if (!fs.existsSync(vdf)) continue;
    const text = fs.readFileSync(vdf, 'utf8');
    for (const m of text.matchAll(/"path"\s+"([^"]+)"/g)) libs.push(path.join(m[1].replace(/\\\\/g, '\\'), 'steamapps'));
  }
  return [...new Set(libs)];
}

function findTModLoader(opt) {
  const cands = [];
  if (opt) cands.push(opt);
  if (process.env.TMODLOADER_PATH) cands.push(process.env.TMODLOADER_PATH);
  for (const lib of steamLibraries()) cands.push(path.join(lib, 'common', 'tModLoader'));
  for (const c of cands) {
    if (c && fs.existsSync(path.join(c, 'tModLoader.dll'))) return path.resolve(c);
  }
  throw new Error('tModLoader not found. Pass --tmodloader "<...>/steamapps/common/tModLoader" or set TMODLOADER_PATH.');
}

function defaultSavedir() {
  if (process.platform === 'win32') {
    return path.join(os.homedir(), 'Documents', 'My Games', 'Terraria', 'tModLoader');
  }
  return path.join(os.homedir(), 'Library', 'Application Support', 'Terraria', 'tModLoader');
}

function resolveSavedir(opt) {
  return path.resolve(opt || process.env.TMODLOADER_SAVEDIR || defaultSavedir());
}

function dotnetExe(tmod) {
  const bundled = path.join(tmod, 'dotnet', process.platform === 'win32' ? 'dotnet.exe' : 'dotnet');
  return fs.existsSync(bundled) ? bundled : 'dotnet';
}

// Compiling needs the .NET SDK; tModLoader's bundled dotnet has the runtime only.
function dotnetSdkExe() {
  const cands = [process.env.TERRARIA_DOTNET_SDK, process.env.DOTNET_EXE, 'dotnet'].filter(Boolean);
  for (const c of cands) {
    const r = spawnSync(c, ['--list-sdks'], { encoding: 'utf8' });
    if (r.status === 0 && (r.stdout || '').trim()) return c;
  }
  throw new Error('No .NET SDK found for compiling. Install .NET SDK 9+ (or set TERRARIA_DOTNET_SDK to dotnet.exe); the bundled tModLoader dotnet is runtime-only and is still used for packing.');
}

function net10Dir(tmod) {
  const base = path.join(tmod, 'dotnet', 'shared', 'Microsoft.NETCore.App');
  if (!fs.existsSync(base)) throw new Error(`missing dotnet shared runtime under ${base}`);
  const vers = fs.readdirSync(base).filter((v) => /^10\./.test(v)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  if (!vers.length) throw new Error(`no .NET 10 runtime under ${base} (tModLoader 1.4.5-dev needs 10.x)`);
  return path.join(base, vers[0]) + path.sep;
}

function runSync(cmd, args, opts) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${path.basename(cmd)} exited with ${r.status}`);
}

function buildEnv(savedir) {
  const base = path.join(savedir, '_buildenv');
  const env = { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', NUGET_XMLDOC_MODE: 'skip', DOTNET_NOLOGO: '1' };
  const map = { DOTNET_CLI_HOME: 'dotnet', APPDATA: 'appdata', NUGET_PACKAGES: 'nuget', TMP: 'tmp', TEMP: 'tmp' };
  for (const [k, sub] of Object.entries(map)) {
    const d = path.join(base, sub);
    fs.mkdirSync(d, { recursive: true });
    env[k] = d;
  }
  return env;
}

function ensureEnabled(modsDir) {
  const f = path.join(modsDir, 'enabled.json');
  let list = [];
  try { list = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
  if (!Array.isArray(list)) list = [];
  if (!list.includes(MOD_NAME)) {
    list.push(MOD_NAME);
    fs.writeFileSync(f, JSON.stringify(list));
  }
}

function cmdBuild(opt) {
  const tmod = findTModLoader(opt.tmodloader);
  const savedir = resolveSavedir(opt.savedir);
  const modDir = path.resolve(opt.mod || MOD_DIR_DEFAULT);
  const dotnetSdk = dotnetSdkExe();
  const dotnet = dotnetExe(tmod);
  const net10 = net10Dir(tmod);
  console.log(`tModLoader : ${tmod}`);
  console.log(`savedir    : ${savedir}`);
  console.log(`mod source : ${modDir}`);
  console.log(`dotnet sdk : ${dotnetSdk}`);
  console.log(`dotnet run : ${dotnet}`);
  console.log(`net10      : ${net10}`);

  // 1. compile (csproj only, no tModLoader build step)
  runSync(dotnetSdk, [
    'build', '-c', 'Release',
    '-p:BuildMod=false', '-p:NuGetAudit=false',
    `-p:tModLoaderSteamPath=${tmod}`,
    `-p:Net10Dir=${net10}`,
  ], { cwd: modDir, env: buildEnv(savedir) });

  // 2. pack .tmod via tModLoader -server -build (needs the game closed)
  const dll = path.join(modDir, DLL);
  if (!fs.existsSync(dll)) throw new Error(`compiled dll not found: ${dll}`);
  runSync(dotnet, [
    path.join(tmod, 'tModLoader.dll'),
    '-server', '-build', modDir,
    '-eac', dll,
    '-tmlsavedirectory', savedir,
  ], { cwd: tmod });

  const packed = path.join(savedir, 'Mods', `${MOD_NAME}.tmod`);
  if (!fs.existsSync(packed)) throw new Error(`packed mod not found: ${packed}`);
  console.log(`packed     : ${packed} (${fs.statSync(packed).size} bytes)`);

  if (opt.install && typeof opt.install === 'string') {
    const target = path.resolve(opt.install);
    const mods = path.join(target, 'Mods');
    fs.mkdirSync(mods, { recursive: true });
    fs.copyFileSync(packed, path.join(mods, `${MOD_NAME}.tmod`));
    ensureEnabled(mods);
    console.log(`installed  : ${path.join(mods, `${MOD_NAME}.tmod`)} (AgentBridge enabled)`);
  } else {
    ensureEnabled(path.join(savedir, 'Mods'));
  }
}

function cmdRun(opt) {
  const tmod = findTModLoader(opt.tmodloader);
  const savedir = resolveSavedir(opt.savedir);
  if (!fs.existsSync(savedir)) throw new Error(`savedir not found: ${savedir}`);
  const dotnet = dotnetExe(tmod);
  const args = [path.join(tmod, 'tModLoader.dll'), '-tmlsavedirectory', savedir];
  console.log(`launching: ${dotnet} ${args.join(' ')}`);
  console.log('Note: Steam must be running and logged in, otherwise tModLoader exits with a Steam error.');
  const child = spawn(dotnet, args, { cwd: tmod, detached: true, stdio: 'ignore' });
  child.unref();
  console.log(`pid=${child.pid}`);
}

const opt = parseArgs(process.argv.slice(2));
const cmd = opt._[0];
try {
  if (cmd === 'build') cmdBuild(opt);
  else if (cmd === 'run') cmdRun(opt);
  else {
    console.log('usage: node scripts/tml.mjs build [--tmodloader DIR] [--savedir DIR] [--mod DIR] [--install DIR]');
    console.log('       node scripts/tml.mjs run   [--tmodloader DIR] [--savedir DIR]');
    process.exitCode = cmd ? 2 : 0;
  }
} catch (e) {
  console.error(`ERROR: ${e.message}`);
  process.exitCode = 1;
}
