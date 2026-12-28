// Standalone WebAuthn fixture. No app profile, external network, user accounts or real keys.
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { once } = require("node:events");
module.exports = async function checkPasskey(win, wc) {
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end("<!doctype html><title>Local WebAuthn fixture</title>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = wc.debugger;
  try {
    assert(!win.isVisible() && !win.isFocusable());
    await wc.loadURL("http://localhost:" + server.address().port + "/");
    client.attach("1.3");
    await client.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    await client.sendCommand("WebAuthn.enable");
    await client.sendCommand("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    const verified = await wc.executeJavaScript(`(async()=>{
     const random=()=>crypto.getRandomValues(new Uint8Array(32));
     const registration=await navigator.credentials.create({publicKey:{
       rp:{name:"Local fixture"},user:{id:random(),name:"tester",displayName:"Tester"},
       challenge:random(),pubKeyCredParams:[{type:"public-key",alg:-7}],
       authenticatorSelection:{residentKey:"required",userVerification:"required"},timeout:5000
     }});
     const challenge=random();
     const signed=await navigator.credentials.get({publicKey:{
       challenge,allowCredentials:[{type:"public-key",id:registration.rawId}],userVerification:"required",timeout:5000
     }});
     const data=JSON.parse(new TextDecoder().decode(signed.response.clientDataJSON));
     return signed.id===registration.id && data.origin===location.origin && data.type==="webauthn.get" &&
       signed.response.signature.byteLength>0;
   })().catch(e=>e.name+" "+e.message)`);
    assert.equal(verified, true);
    console.log("Isolated WebAuthn creation and assertion passed");
  } finally {
    if (client.isAttached()) client.detach();
    server.close();
    server.closeAllConnections();
  }
};
