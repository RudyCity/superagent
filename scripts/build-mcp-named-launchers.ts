#!/usr/bin/env bun
/**
 * Build the Named MCP stack launchers and write the release manifest.
 *
 * v3 (native flip): both launchers are native Rust binaries
 * (mcp-tunnel-anchor + mcp-named-owner, built from
 * apps/superagent-core). No Cloudflare token, OAuth grant, runtime
 * process or user
 * profile is accessed. The release carries the manifest alongside
 * its version-matched binaries.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {spawnSync} from "node:child_process";

const EXE_SUFFIX=process.platform==="win32" ? ".exe" : "";
export const BUNDLES=[`mcp-tunnel-anchor${EXE_SUFFIX}`,`mcp-named-owner${EXE_SUFFIX}`] as const;
export const LEGACY_BUNDLES=["mcp-tunnel-anchor.js","mcp-named-owner.js"] as const;
export const V2_BUNDLES=[`mcp-tunnel-anchor${EXE_SUFFIX}`,"mcp-named-owner.js"] as const;
export type McpNamedLauncherManifest={
  schemaVersion:1|2|3;
  package:"superagent";
  version:string;
  target:"bun"|"native";
  scripts:Record<string,string>;
};
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const STAGE=path.join(ROOT,"dist","scripts");
function requireFile(file:string,max=20_000_000,min=1024):Buffer{
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||
     stat.size<min||stat.size>max)
    throw Error("MCP_NAMED_LAUNCHER_ARTIFACT_UNSAFE");
  return fs.readFileSync(file);
}
export function digest(file:string):string{
  return crypto.createHash("sha256").update(requireFile(file)).digest("hex");
}
export function verifyMcpNamedLauncherArtifacts(root=ROOT):McpNamedLauncherManifest{
  const data=requireFile(path.join(root,"dist/scripts/mcp-named-launchers.json"),8192,100);
  const manifest=JSON.parse(data.toString("utf8")) as McpNamedLauncherManifest;
  const pkg=JSON.parse(fs.readFileSync(path.join(root,"package.json"),"utf8")) as {
    name:string;version:string;
  };
  const expectedNames = manifest?.schemaVersion===3
    ? [...BUNDLES].sort().join(",")
    : manifest?.schemaVersion===2
      ? [...V2_BUNDLES].sort().join(",")
      : manifest?.schemaVersion===1
        ? [...LEGACY_BUNDLES].sort().join(",")
        : "";
  const targetOk = manifest?.schemaVersion===1
    ? manifest.target==="bun"
    : manifest?.target==="native";
  if(!expectedNames||manifest.package!=="superagent"||!targetOk||
     manifest.version!==pkg.version||pkg.name!=="superagent"||
     !manifest.scripts||Object.keys(manifest.scripts).sort().join(",")!==expectedNames)
    throw Error("MCP_NAMED_LAUNCHER_MANIFEST_VERSION_OR_SCHEMA_MISMATCH");
  for(const name of Object.keys(manifest.scripts)){
    const file=path.join(root,"dist","scripts",name);
    const sha=manifest.scripts[name];
    if(!/^[a-f0-9]{64}$/.test(sha)||digest(file)!==sha)
      throw Error("MCP_NAMED_LAUNCHER_SHA256_MISMATCH");
  }
  return manifest;
}
if(import.meta.main){
  const pkg=JSON.parse(fs.readFileSync(path.join(ROOT,"package.json"),"utf8"));
  if(pkg.name!=="superagent"||typeof pkg.version!=="string")
    throw Error("MCP_NAMED_LAUNCHER_PACKAGE_MISMATCH");
  fs.mkdirSync(STAGE,{recursive:true});
  for(const name of BUNDLES){
    const target=path.join(STAGE,name);
    if(fs.existsSync(target)&&fs.lstatSync(target).isSymbolicLink())
      throw Error("MCP_NAMED_LAUNCHER_OUTPUT_SYMLINK");
  }
  // Native binaries (cargo, release profile): anchor + owner + core server.
  const cargoBin=path.join(os.homedir(),".cargo","bin");
  const cargoBinName=process.platform==="win32" ? "cargo.exe" : "cargo";
  const cargoExe=fs.existsSync(path.join(cargoBin,cargoBinName))
    ? path.join(cargoBin,cargoBinName) : "cargo";
  const cargoEnv={...process.env};
  const currentPath=cargoEnv.PATH||"";
  if(!currentPath.includes(cargoBin)) cargoEnv.PATH=`${cargoBin}${path.delimiter}${currentPath}`;
  const nativeBuild=spawnSync(cargoExe,[
    "build","--release","--bin","mcp-tunnel-anchor","--bin","mcp-named-owner","--bin","superagent-core",
    "--manifest-path",path.join(ROOT,"apps","superagent-core","Cargo.toml"),
  ],{cwd:ROOT,encoding:"utf8",timeout:20*60_000,windowsHide:true,
      maxBuffer:64*1024*1024,env:cargoEnv,stdio:"inherit"});
  if(nativeBuild.error||nativeBuild.status!==0)
    throw Error("MCP_NAMED_LAUNCHER_BUILD_FAILED");
  for(const name of BUNDLES){
    const source=path.join(ROOT,"apps","superagent-core","target","release",name);
    if(!fs.existsSync(source))
      throw Error("MCP_NAMED_LAUNCHER_BUILD_FAILED");
    fs.copyFileSync(source,path.join(STAGE,name));
  }
  const scripts=Object.fromEntries(BUNDLES.map(name=>[name,digest(path.join(STAGE,name))]));
  const result:McpNamedLauncherManifest={
    schemaVersion:3,package:"superagent",version:pkg.version,
    target:"native",scripts,
  };
  const manifestFile=path.join(STAGE,"mcp-named-launchers.json");
  if(fs.existsSync(manifestFile)&&fs.lstatSync(manifestFile).isSymbolicLink())
    throw Error("MCP_NAMED_LAUNCHER_MANIFEST_SYMLINK");
  fs.writeFileSync(manifestFile,JSON.stringify(result,null,2)+"\n");
  verifyMcpNamedLauncherArtifacts(ROOT);
  console.log("[Named MCP] native anchor + native owner bundled and SHA-256 verified, version "+pkg.version);
}
