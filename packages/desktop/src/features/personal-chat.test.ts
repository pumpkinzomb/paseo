import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
let wrapper=AXUIElement("AXMain",[:],[pane])
win.attrs["children"]=[nav,wrapper]
editor.attrs["hint"]="메시지 보내기"
precondition(dotConversation(win)?.root === pane)
wrapper.attrs["url"]=b
precondition(dotConversation(win) == nil)
wrapper.attrs["url"]=nil
wrapper.attrs["children"]=[pane,AXUIElement("AXMain")]
precondition(dotConversation(win) == nil)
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
import AppKit
${logic}
let target = CGRect(x:-800,y:100,width:600,height:400)
let point = CGPoint(x:-700,y:200)
precondition(requiresTabInput("com.google.Chrome",front:false,selected:true))
precondition(requiresTabInput("com.google.Chrome",front:true,selected:false))
precondition(requiresTabInput("org.chromium.Chromium",front:false,selected:false))
precondition(!requiresTabInput("com.google.Chrome",front:true,selected:true))
precondition(!requiresTabInput("com.apple.TextEdit",front:false,selected:false))
let pair = chromeMousePair(343,target,point)!
precondition(pair.map { $0.type } == [.leftMouseDown,.leftMouseUp])
for event in pair {
  precondition(event.location == point && NSEvent(cgEvent:event)?.windowNumber == 343)
  precondition(event.getIntegerValueField(.mouseEventClickState) == 1)
}
precondition(chromeMousePair(343,target,.zero) == nil)
precondition(chromeMousePair(0,target,point) == nil)
let spa = webPressResult("tab",dispatched:true,changed:false,contentChanged:true)
precondition(spa["contentChangeObserved"] as? Bool == true && spa["navigationObserved"] as? Bool == false)
precondition(spa["unconfirmed"] as? Bool == true)
let hit = destinationMatches("Social channels", before:"Workspace", after:" SOCIAL   channels ")
precondition(hit)
let result = webPressResult("tab",dispatched:true,changed:false,destination:hit)
precondition(result["destinationObserved"] as? Bool == true && result["unconfirmed"] as? Bool == false)
precondition(result["navigationObserved"] as? Bool == false && result["contentChangeObserved"] as? Bool == true)
for (before,after) in [(nil,"Social channels"),("Social channels","Social channels"),("Workspace","Social channels saved"),("Workspace",nil)] as [(String?,String?)] {
  precondition(!destinationMatches("Social channels",before:before,after:after))
}
precondition(webPressResult("tab",dispatched:false,changed:false,destination:true)["unconfirmed"] as? Bool == true)
precondition(movieSize(CGSize(width:1400,height:795),scale:1) == CGSize(width:1400,height:794))
precondition(movieSize(CGSize(width:1400,height:795),scale:2) == CGSize(width:1600,height:908))
precondition(movieSize(.zero,scale:1) == .zero)
for sent in [true,false] {
  for changed in [true,false] {
    let result = webPressResult("test",dispatched:sent,changed:changed)
    precondition(result["pressed"] == nil && result["unconfirmed"] as? Bool == true)
    precondition(result["navigationObserved"] as? Bool == (sent && changed))
    precondition(result["retryAutomatically"] as? Bool == false)
  }
}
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
  "uses Accessibility for personal chats but isolates the sidebar and desktop grants",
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
    expect(gate).toContain("globalControl || (claudeApp && !directDuet)");
    expect(source).toContain('if directDuet && action == "windows"');
    expect(source).toContain("if directDuet && boundChat != duetHome");
    const input = `
import Foundation
let directDot = true, claudeApp = false
${policy}
let name="neko.test."+UUID().uuidString
let store=UserDefaults(suiteName:name)!
defer { store.removePersistentDomain(forName:name) }
let pin = String(repeating:"a",count:64)
let other = String(repeating:"b",count:64)
for scope in ["dot","claude"] {
  precondition(permitsControl(store,scope,pin,personal:true,accessible:true))
  precondition(!permitsControl(store,scope,pin,personal:true,accessible:false))
  precondition(!permitsControl(store,scope,"",personal:true,accessible:true))
  store.set(other,forKey:grantKey(scope)!)
  precondition(permitsControl(store,scope,pin,personal:true,accessible:true))
  precondition(store.string(forKey:grantKey(scope)!) == other)
}
store.set(true,forKey:claudePausedKey)
migrateDuetPause(store)
precondition(store.bool(forKey:duetPausedKey))
store.set(false,forKey:duetPausedKey)
store.removeObject(forKey:claudeKey)
migrateDuetPause(store)
precondition(!store.bool(forKey:duetPausedKey))
precondition(permitsControl(store,"claude",pin,personal:true,accessible:true))
precondition(!permitsControl(store,"claude",other,personal:false,accessible:true))
store.set(other,forKey:claudeKey)
precondition(!permitsControl(store,"mac",pin,personal:true,accessible:true))
precondition(!permitsControl(store,"mac",pin,personal:false,accessible:true))
precondition(!permitsControl(store,"claude",pin,personal:false,accessible:true))
precondition(permitsControl(store,"claude",other,personal:false,accessible:true))
store.set(pin,forKey:desktopKey)
precondition(permitsControl(store,"claude",pin,personal:false,accessible:true))
precondition(!permitsControl(store,"mac",pin,personal:false,accessible:false))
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
      swift.indexOf("func movieSize("),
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

it.skipIf(process.platform !== "darwin")(
  "only a live desktop capture may wake the screen permission helper",
  () => {
    const swift = readFileSync(
      new URL("../../native/window-assist.swift", import.meta.url),
      "utf8",
    );
    const input =
      "import Foundation\n" +
      swift.slice(swift.indexOf("let desktopKey ="), swift.indexOf("let requestScope =")) +
      swift.slice(swift.indexOf("func hasGrant("), swift.indexOf("// Personal helpers")) +
      swift.slice(
        swift.indexOf("let captureKey ="),
        swift.indexOf("let trusted = AXIsProcessTrusted()"),
      ) +
      `
let id = UUID().uuidString
let store = UserDefaults(suiteName:id)!
defer { store.removePersistentDomain(forName:id) }
let pin = String(repeating:"a",count:64)
let req=["id":id,"pin":pin,"until":"160","pid":String(getpid())]
store.set(req,forKey:captureKey)
var prompts = 0
let ask = { prompts += 1; return false }
precondition(!requestScreenOnce(store,preflight:{false},prompt:ask))
precondition(!requestScreenOnce(UserDefaults(suiteName:id)!,preflight:{false},prompt:ask))
precondition(requestScreenOnce(store,preflight:{true},prompt:ask))
precondition(prompts == 1)
precondition(!liveCapture(store,id:id,now:100))
store.set(pin,forKey:desktopKey)
precondition(liveCapture(store,id:id,now:100))
precondition(!liveCapture(store,id:UUID().uuidString,now:100))
precondition(!liveCapture(store,id:id,now:160))
store.removeObject(forKey:desktopKey)
precondition(!liveCapture(store,id:id,now:101))
print("ok")
`;
    expect(execFileSync("swift", ["-"], { input, encoding: "utf8", timeout: 20000 }).trim()).toBe(
      "ok",
    );
  },
);

it.skipIf(process.platform !== "darwin")(
  "distinguishes profiles and external displays and never guesses an ambiguous shared window",
  () => {
    const swift = readFileSync(
      new URL("../../native/window-assist.swift", import.meta.url),
      "utf8",
    );
    const input =
      "import CoreGraphics\nimport Foundation\n" +
      swift.slice(swift.indexOf("func windowLabel("), swift.indexOf("func visibleFrames(")) +
      swift.slice(
        swift.indexOf("struct WindowIdentity"),
        swift.indexOf("@available(macOS 15.2, *)\nfinal class DirectWindowPicker"),
      ) +
      `
let monitor = CGRect(x:-1440,y:50,width:1400,height:795)
let main = CGRect(x:0,y:50,width:1400,height:795)
let wanted = WindowIdentity(pid:10,frame:monitor,title:"Studio")
let other = WindowIdentity(pid:11,frame:monitor,title:"Studio")
let moved = WindowIdentity(pid:10,frame:main,title:"Studio")
let blank = WindowIdentity(pid:10,frame:monitor,title:"")
let changed = WindowIdentity(pid:10,frame:monitor,title:"Inbox")
precondition(wanted.match(in:[nil,other,moved,blank]) == 3)
precondition(wanted.match(in:[wanted,blank]) == nil)
precondition(wanted.match(in:[changed,other,moved]) == nil)
precondition(wanted.previewMatch(in:[changed,other,moved]) == 0)
precondition(wanted.previewMatch(in:[other,moved]) == nil)
precondition(wanted.previewMatch(in:[changed,changed]) == nil)
precondition(wanted.match(in:[other,wanted]) == 1)
var pinned = wanted
pinned.number = 42
let preview = WindowIdentity(pid:10,frame:monitor.offsetBy(dx:0.5,dy:-1),title:"Studio - Chrome",number:42)
let replacement = WindowIdentity(pid:10,frame:monitor,title:"Studio",number:43)
precondition(pinned.resolve(in:[replacement,preview]).index == 1)
precondition(pinned.resolve(in:[replacement]).reason == "window_id_changed")
precondition(pinned.resolve(in:[other]).reason == "owner_not_visible")
precondition(pinned.resolve(in:[preview,preview]).reason == "duplicate_id")
precondition(wanted.resolve(in:[moved]).reason == "bounds_mismatch")
precondition(wanted.resolve(in:[changed]).reason == "title_mismatch")
precondition(wanted.resolve(in:[wanted,blank]).reason == "multiple_windows")
precondition(wanted.resolve(in:[blank]).index == 0)
precondition(wanted.resolve(in:[WindowIdentity(pid:10,frame:monitor.offsetBy(dx:1,dy:0),title:"Studio")]).index == 0)
precondition(missingFrames([main,monitor],[main]) == [monitor])
precondition(missingFrames([monitor,monitor],[monitor]) == [monitor])
precondition(windowLabel("Chrome","",10,monitor).contains("1400×795 @ -1440,50"))
precondition(windowLabel("Chrome","Studio",10,monitor) != windowLabel("Chrome","Studio",11,monitor))
print("ok")
`;
    expect(execFileSync("swift", ["-"], { input, encoding: "utf8", timeout: 20000 }).trim()).toBe(
      "ok",
    );
  },
);

it.skipIf(process.platform !== "darwin")(
  "renders the single-window chooser with synthetic previews and clears stale choices and images",
  () => {
    const dir = new URL("../../native/", import.meta.url);
    const source = readFileSync(new URL("window-assist.swift", dir), "utf8");
    expect(source).not.toContain("panel.sharingType = .none");
    expect(source).toContain("let shareMinutes = 30");
    expect(source).toContain(".seconds(shareMinutes * 60)");
    const template = readFileSync(new URL("tests/window-picker.swift.in", dir), "utf8");
    const identity = source.slice(
      source.indexOf("struct WindowIdentity"),
      source.indexOf("@available(macOS 15.2, *)\nfinal class DirectWindowPicker"),
    );
    const component = source.slice(
      source.indexOf("// MARK: - Single-window chooser"),
      source.indexOf("@MainActor final class WindowChooser"),
    );
    const folder = mkdtempSync(join(tmpdir(), "neko-picker-"));
    try {
      const input = join(folder, "preview.swift");
      const executable = join(folder, "preview");
      writeFileSync(
        input,
        template.replace(
          "// COMPONENT",
          () =>
            identity +
            source.slice(
              source.indexOf("let screenAskedKey ="),
              source.indexOf("func liveCapture("),
            ) +
            component,
        ),
      );
      execFileSync("swiftc", [input, "-o", executable], { timeout: 45000 });
      expect(
        execFileSync(executable, [], {
          env: { ...process.env, NEKO_PICKER_FIXTURE: folder },
          timeout: 15000,
          encoding: "utf8",
        }).trim(),
      ).toBe("ok");
      for (const theme of ["light", "dark"]) {
        const png = readFileSync(join(folder, theme + ".png"));
        expect(png.readUInt32BE(16)).toBeGreaterThanOrEqual(746);
        expect(png.readUInt32BE(20)).toBeGreaterThanOrEqual(574);
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
  65000,
);

it.skipIf(process.platform !== "darwin")(
  "defers only the requested capture and cancels on target change or stop",
  () => {
    const source = readFileSync(
      new URL("../../native/window-assist.swift", import.meta.url),
      "utf8",
    );
    const input =
      'import Foundation\nlet productName = "Neko Agent"\n' +
      source.slice(
        source.indexOf("// MARK: - Deferred capture"),
        source.indexOf("// MARK: - Single-window movie"),
      ) +
      `
Task { @MainActor in
 let queue = PendingWindowCapture()
 for action in ["record_start","screenshot"] {
   var ticks = 0
   var runs = 0
   queue.start(action:action, valid:{true}, ready:{ticks >= 1740}, sleep:{ticks += 1}, execute:{
     runs += 1
     return ["done":action]
   })
   precondition(queue.status()["capture"] as? String == "waiting_for_permission")
   queue.start(action:action, valid:{true}, ready:{true}, execute:{fatalError("duplicate")})
   while queue.running { await Task.yield() }
   precondition(ticks == 1740 && runs == 1)
   precondition(queue.status()["done"] as? String == action)
   precondition(queue.status()["capture"] as? String == "idle")
   queue.start(action:action, valid:{false}, ready:{true}, execute:{fatalError("changed")})
   while queue.running { await Task.yield() }
   precondition(queue.status()["capture"] as? String == "window_changed")
   queue.start(action:action, valid:{true}, ready:{true}, execute:{fatalError("cancelled")})
   queue.cancel()
   await Task.yield()
   precondition(queue.status()["capture"] as? String == "idle")
 }
 print("ok")
 exit(0)
}
dispatchMain()
`;
    expect(execFileSync("swift", ["-"], { input, encoding: "utf8", timeout: 20000 }).trim()).toBe(
      "ok",
    );
  },
);

it("keeps Chrome window selection and recording controls behind the user's work", () => {
  const source = readFileSync(new URL("../../native/window-assist.swift", import.meta.url), "utf8");
  const desktop = source.slice(
    source.indexOf("static func desktop("),
    source.indexOf("static var chats"),
  );
  expect(desktop).toContain("options.activates = false");
  expect(desktop).not.toMatch(/kAXRaiseAction|activate\(|kAXFrontmostAttribute/);
  const chrome = source.slice(
    source.indexOf("static func handleChromePress"),
    source.indexOf("static func list()"),
  );
  expect(chrome).toContain("AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(pid)");
  expect(chrome).toContain("chromeWindowNumber(pid) == number");
  expect(chrome).toContain("event.postToPid(pid)");
  expect(chrome).toMatch(
    /if deferBackgroundChromeInput\(ref,press:item\) .*return true[^]*?for event in pair/,
  );
  expect(source).toContain(
    '(action == "press" || action == "fill") && deferBackgroundChromeInput(ref,press:action == "press" ? item:nil)',
  );
  expect(source).toContain("background_chrome_use_connected_tab");
  expect(chrome).not.toMatch(/isActive|activate\(|CreateSystemWide|warpMouse|event\.post\(/);
});

// macOS integration runner with PostEvent permission. Only target our own
// helper window, never the foreground process or the global mouse stream.
it.skipIf(process.platform !== "darwin" || process.env.NEKO_TEST_WINDOW_INPUT !== "1")(
  "delivers exactly one local click inside a background window across processes",
  () => {
    const source = readFileSync(
      new URL("../../native/window-assist.swift", import.meta.url),
      "utf8",
    );
    const pair = source.slice(
      source.indexOf("func chromeMousePair("),
      source.indexOf("struct Item {"),
    );
    const post = source.slice(
      source.indexOf("    for event in pair {", source.indexOf("static func handleChromePress")),
      source.indexOf("    let deadline", source.indexOf("static func handleChromePress")),
    );
    const dir = mkdtempSync(join(tmpdir(), "neko-click-"));
    try {
      const file = join(dir, "probe.swift");
      const exe = join(dir, "probe");
      writeFileSync(
        file,
        `import AppKit
${pair}
if CommandLine.arguments.count == 4 {
  let pid = getppid()
  let args = CommandLine.arguments
  let frame = CGRect(x:Double(args[2])!,y:Double(args[3])!,width:200,height:180)
  let pair = chromeMousePair(UInt32(args[1])!,frame,CGPoint(x:frame.minX+75,y:frame.minY+50))!
  precondition(CGPreflightPostEventAccess())
  ${post}
  RunLoop.current.run(until:Date(timeIntervalSinceNow:0.25))
  exit(0)
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
class Receiver:NSView {
  var points = [CGPoint]()
  override func acceptsFirstMouse(for event:NSEvent?) -> Bool { true }
  override func mouseDown(with event:NSEvent) { precondition(points.isEmpty); points.append(event.locationInWindow) }
  override func mouseUp(with event:NSEvent) { precondition(points.count == 1); points.append(event.locationInWindow) }
}
let w = NSWindow(contentRect:CGRect(x:20,y:20,width:200,height:180),styleMask:.borderless,backing:.buffered,defer:false)
w.isOpaque=false
w.backgroundColor = .clear
w.hasShadow=false
let receiver = Receiver(frame:CGRect(x:0,y:0,width:200,height:180))
w.contentView = receiver
w.level = NSWindow.Level(rawValue:-1)
w.orderBack(nil)
let child = Process()
child.executableURL = URL(fileURLWithPath:CommandLine.arguments[0])
child.arguments = [String(w.windowNumber),String(Double(w.frame.minX)),String(Double(NSScreen.screens[0].frame.height-w.frame.maxY))]
DispatchQueue.main.async { try! child.run() }
Timer.scheduledTimer(withTimeInterval:2,repeats:false) { _ in
  precondition(receiver.points == [CGPoint(x:75,y:130),CGPoint(x:75,y:130)])
  print("ok")
  exit(0)
}
app.run()
`,
      );
      execFileSync("swiftc", [file, "-o", exe], { timeout: 30000 });
      expect(execFileSync(exe, [], { encoding: "utf8", timeout: 8000 }).trim()).toBe("ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  42000,
);
