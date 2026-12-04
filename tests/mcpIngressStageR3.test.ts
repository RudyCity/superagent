import {describe,it,expect} from "vitest";
import {isPermittedMcpIngressPath,startVerifiedMcpIngress}
 from "../src/core/runtime/mcpIngressStage.js";
describe("R3 ingress owner hard boundary",()=>{
 it("only routes explicit MCP and OAuth endpoints, never owner control or Core",()=>{
   const ok=[["GET","/.well-known/oauth-authorization-server"],
     ["GET","/.well-known/oauth-protected-resource/mcp"],
     ["POST","/oauth/register"],["POST","/oauth/token"],
     ["GET","/oauth/authorize"],["POST","/oauth/authorize"],["POST","/oauth/authorize/setup"],
     ["POST","/mcp"],["DELETE","/mcp"]];
   for(const [method,path] of ok)
      expect(isPermittedMcpIngressPath(method,path),method+" "+path).toBe(true);
   const bad=[["GET","/_internal/owner/status"],["POST","/_internal/owner/drain"],
     ["GET","/api/status"],["POST","/api/chat"],
     ["POST","/.well-known/oauth-authorization-server"],
     ["GET","/oauth/token"],["GET","/oauth/authorize/setup"],["POST","/oauth/authorize/setup/extra"],["GET","/mcp/../_internal/owner/status"],
     ["POST","/mcp%2f../_internal/owner/drain"]];
   for(const [method,path] of bad)
      expect(isPermittedMcpIngressPath(method,path),method+" "+path).toBe(false);
 });
 it("allows encoded OAuth redirect URI in query but forbids encoded separators in path",()=>{
   const oauthQuery="/oauth/authorize?client_id=chatgpt&redirect_uri=https%3A%2F%2Fchatgpt.example%2Foauth%2Fcallback";
   expect(isPermittedMcpIngressPath("GET",oauthQuery)).toBe(true);
   expect(isPermittedMcpIngressPath("GET","/oauth%2Fauthorize?redirect_uri=https%3A%2F%2Fgood.test")).toBe(false);
   expect(isPermittedMcpIngressPath("POST","/mcp%5c../_internal/owner/status?redirect_uri=https%3A%2F%2Fgood.test")).toBe(false);
   expect(isPermittedMcpIngressPath("POST","/_internal/owner/bootstrap/rotate")).toBe(false);
 });

 it("refuses a claimed MCP target without OS listener ownership",async()=>{
   await expect(startVerifiedMcpIngress({
     ingressPort:55211,targetPort:55212,targetPid:99999999,
   })).rejects.toThrow(/not verified/);
   await expect(startVerifiedMcpIngress({
     ingressPort:6789,targetPort:55212,targetPid:1,
   })).rejects.toThrow();
 });
});

describe("R3 ingress proxy header trust",()=>{
 it("does not forward untrusted proxy identity or hop-by-hop headers",async()=>{
   const {sanitizedMcpIngressHeaders}=await import("../src/core/runtime/mcpIngressStage.js");
   const result=sanitizedMcpIngressHeaders({
     host:"attacker.invalid","x-forwarded-host":"attacker.invalid",
     "x-forwarded-proto":"https","x-real-ip":"192.0.2.1",
     forwarded:"for=attacker.invalid","proxy-authorization":"secret",
     connection:"close",upgrade:"websocket",
     authorization:"Bearer test-token","mcp-session-id":"session",
     "content-type":"application/json",
   },51001);
   expect(result).toMatchObject({host:"127.0.0.1:51001",
     authorization:"Bearer test-token","mcp-session-id":"session",
     "content-type":"application/json"});
   expect(result).not.toHaveProperty("x-forwarded-host");
   expect(result).not.toHaveProperty("forwarded");
   expect(result).not.toHaveProperty("x-real-ip");
   expect(result).not.toHaveProperty("proxy-authorization");
   expect(result).not.toHaveProperty("connection");
 });
});
