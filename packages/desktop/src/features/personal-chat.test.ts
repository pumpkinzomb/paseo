import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { it, expect } from "vitest";

it.skipIf(process.platform !== "darwin")(
  "requires a single consistent Dot identity across navigation and composer",
  () => {
    const swift = readFileSync(
      new URL("../../native/window-assist.swift", import.meta.url),
      "utf8",
    );
    const start = swift.indexOf("func dotURL(");
    const end = swift.indexOf("func dotEditor(");
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const input =
      "import Foundation\n" +
      swift.slice(start, end) +
      `
 let id = "https://chatgpt.com/dots/dot_12345678"
 precondition(dotURL(id+"/") == id)
 for bad in ["https://chatgpt.com/dots/home", "https://chatgpt.com.evil/dots/dot_12345678",id+"?redirect", "codex://orbit", "app://local/index.html"] {
    precondition(dotURL(bad) == nil)
 }
 let chat = "https://claude.ai/chat/01234567-89ab-cdef-0123-456789abcdef"
 let panel = "?artifact=01234567-89ab-cdef-0123-456789abcdef"
 precondition(claudeChatURL(chat + panel) == chat)
 precondition(claudeChatURL(chat + "/") == chat)
 for bad in [chat + "?redirect=x",chat + panel + "&extra=x",chat + "?artifact=other",chat + "#other","https://claude.ai/messages" + panel,chat.replacingOccurrences(of:"claude.ai",with:"claude.ai.invalid")] {
   precondition(claudeChatURL(bad) == nil)
 }
 var sample = DotEvidence()
 sample.selected.insert(id)
 sample.mains = 1
 sample.editors = 1
 precondition(sample.resolve() == nil)
 sample.main.insert(id)
 precondition(sample.resolve() == id)
 sample.selected = ["https://chatgpt.com/dots/dot_87654321"]
 precondition(sample.resolve() == nil)
 sample.selected.insert(id)
 precondition(sample.resolve() == nil)
 sample.selected = [id]
 sample.editors = 2
 precondition(sample.resolve() == nil)
 sample.editors = 1
 sample.mains = 2
 precondition(sample.resolve() == nil)
 print("ok")
 `;
    expect(execFileSync("swift", ["-"], { input, encoding: "utf8", timeout: 20000 }).trim()).toBe(
      "ok",
    );
  },
  25000,
);

it.skipIf(process.platform !== "darwin")(
  "binds only the verified main pane and rejects a switched Dot, dialog, or misleading link",
  () => {
    const source = readFileSync(
      new URL("../../native/window-assist.swift", import.meta.url),
      "utf8",
    );
    const logic = source.slice(source.indexOf("func dotURL("), source.indexOf("func chatAddress("));
    const input = `
import Foundation
let kAXTitleAttribute="title", kAXDescriptionAttribute="desc", kAXPlaceholderValueAttribute="hint"
let kAXRoleAttribute="role", kAXSubroleAttribute="subrole", kAXSelectedAttribute="selected"
let kAXURLAttribute="url", kAXDocumentAttribute="doc", kAXChildrenAttribute="children"
final class AXUIElement {
  var attrs: [String:Any]
  init(_ role:String, _ attrs:[String:Any] = [:], _ children:[AXUIElement] = []) {
    self.attrs=attrs
    self.attrs["role"]=role
    self.attrs["children"]=children
  }
}
func attr(_ n:AXUIElement,_ k:String) -> Any? { n.attrs[k] }
func string(_ n:AXUIElement,_ k:String) -> String { attr(n,k) as? String ?? "" }
func documentURL(_ n:AXUIElement,_ k:String) -> String? { attr(n,k) as? String }
func duetDialog(_ n:AXUIElement) -> Bool { string(n,"role")=="AXSheet" }
${logic}
let a="https://chatgpt.com/dots/dot_12345678", b="https://chatgpt.com/dots/dot_87654321"
let row=AXUIElement("AXLink",["selected":true,"url":a])
let nav=AXUIElement("AXNavigation",[:],[row, AXUIElement("AXLink",["url":b])])
let heading=AXUIElement("AXHeading",["url":a])
let editor=AXUIElement("AXTextArea",["hint":"메시지"])
let pane=AXUIElement("AXGroup",["subrole":"AXLandmarkMain"],[heading,editor,AXUIElement("AXLink",["url":b])])
let unrelated=AXUIElement("AXTextArea",["hint":"Message"])
let win=AXUIElement("AXWindow",[:],[unrelated,nav,pane])
precondition(dotConversation(win)?.root === pane)
precondition(dotConversation(win)?.address == a)
precondition(dotConversation(win,direct:b) == nil)
row.attrs["url"]=b
precondition(dotConversation(win) == nil)
row.attrs["url"]=a
heading.attrs["url"]=nil
precondition(dotConversation(win) == nil)
precondition(dotConversation(win,direct:a)?.root === pane)
heading.attrs["url"]=a
row.attrs["selected"]=false
precondition(dotConversation(win) == nil)
row.attrs["AXCurrent"]="page"
precondition(dotConversation(win)?.address == a)
editor.attrs["hint"]="Search"
precondition(dotConversation(win) == nil)
editor.attrs["hint"]="Message"
win.attrs["children"]=[nav,pane,AXUIElement("AXSheet")]
precondition(dotConversation(win) == nil)
win.attrs["children"]=[nav,pane,AXUIElement("AXMain")]
precondition(dotConversation(win) == nil)
print("ok")
`;
    expect(execFileSync("swift", ["-"], { input, encoding: "utf8", timeout: 20000 }).trim()).toBe(
      "ok",
    );
  },
  25000,
);

it.skipIf(process.platform !== "darwin")(
  "allows a minimized control without geometry only inside its verified window",
  () => {
    const source = readFileSync(
      new URL("../../native/window-assist.swift", import.meta.url),
      "utf8",
    );
    const logic = source.slice(
      source.indexOf("func conversationRect("),
      source.indexOf("struct Item {"),
    );
    const input = `import Foundation
import CoreGraphics
${logic}
let frame = CGRect(x: 0,y: 0,width: 200,height: 200)
let button = CGRect(x: 10,y: 10,width: 20,height: 20)
precondition(conversationRect(background:true,sameWindow:true,hidden:false,frame:nil,rect:nil) == CGRect.zero)
precondition(conversationRect(background:true,sameWindow:false,hidden:false,frame:frame,rect:button) == nil)
precondition(conversationRect(background:true,sameWindow:true,hidden:true,frame:nil,rect:nil) == nil)
precondition(conversationRect(background:false,sameWindow:true,hidden:false,frame:nil,rect:nil) == nil)
precondition(conversationRect(background:false,sameWindow:true,hidden:false,frame:frame,rect:button) == button)
precondition(conversationRect(background:false,sameWindow:true,hidden:false,frame:button,rect:frame) == nil)
print("ok")
`;
    expect(execFileSync("swift", ["-"], { input, encoding: "utf8", timeout: 20000 }).trim()).toBe(
      "ok",
    );
  },
  25000,
);

it.skipIf(process.platform !== "darwin")(
  "requests Dot access on first connect and isolates the grant",
  () => {
    const source = readFileSync(
      new URL("../../native/window-assist.swift", import.meta.url),
      "utf8",
    );
    const policy = source.slice(source.indexOf("let desktopKey ="), source.indexOf("let prefs ="));
    const gate = source.slice(
      source.indexOf("let needsGrant ="),
      source.indexOf("func windowList()"),
    );
    expect(gate).toContain("globalControl || claudeApp || directDot");
    expect(gate).toContain('"scope":requestScope');
    expect(gate).toContain("paseo://settings/mac-control");
    expect(source.slice(0, source.indexOf("let needsGrant ="))).not.toContain(
      "dot_access_required",
    );
    const input = `
import Foundation
let directDot = true, claudeApp = false
${policy}
let name="neko.test."+UUID().uuidString
let store=UserDefaults(suiteName:name)!
defer { store.removePersistentDomain(forName:name) }
precondition(requestScope=="dot" && !hasGrant(store,requestScope,"a"))
store.set("a",forKey:grantKey(requestScope)!)
precondition(hasGrant(store,"dot","a") && !hasGrant(store,"dot","b"))
precondition(!hasGrant(store,"mac","a") && !hasGrant(store,"claude","a"))
store.set("a",forKey:claudeKey)
store.removeObject(forKey:dotKey)
precondition(!hasGrant(store,"dot","a") && hasGrant(store,"claude","a"))
store.set("a",forKey:desktopKey)
precondition(hasGrant(store,"dot","a") && !hasGrant(store,"unknown","a"))
print("ok")
`;
    expect(execFileSync("swift", ["-"], { input, encoding: "utf8", timeout: 20000 }).trim()).toBe(
      "ok",
    );
  },
  25000,
);

it.skipIf(process.platform !== "darwin")(
  "limits the personal app implicit press to the exact verified draft and same window",
  () => {
    const swift = readFileSync(
      new URL("../../native/window-assist.swift", import.meta.url),
      "utf8",
    );
    const fn = swift.slice(
      swift.indexOf("func personalSendCandidate("),
      swift.indexOf("struct Item {"),
    );
    const input = `${fn}
precondition(personalSendCandidate("AXButton","보내기",true,true))
precondition(personalSendCandidate("AXButton","Send message",true,true))
precondition(!personalSendCandidate("AXButton","보내기",false,true))
precondition(!personalSendCandidate("AXButton","보내기",true,false))
precondition(!personalSendCandidate("AXLink","보내기",true,true))
precondition(!personalSendCandidate("AXButton","Forward",true,true))
print("ok")
`;
    expect(execFileSync("swift", ["-"], { input, encoding: "utf8", timeout: 20000 }).trim()).toBe(
      "ok",
    );
  },
  25000,
);
