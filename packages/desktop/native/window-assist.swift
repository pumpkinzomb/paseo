import AVFoundation
import CryptoKit
import SwiftUI
import AppKit
import ScreenCaptureKit
import ApplicationServices

// The helper lives in Contents/Helpers. Never derive the product name from a
// staging directory or the compatibility executable filename.
let productName: String = {
  guard let url = Bundle.main.executableURL else { return "Neko Agent" }
  let bundle = url.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  return Bundle(url:bundle)?.object(forInfoDictionaryKey:"NekoProductName") as? String ?? "Neko Agent"
}()
ProcessInfo.processInfo.processName = productName
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
func send(_ result: [String: Any]) {
  guard var data = try? JSONSerialization.data(withJSONObject: result) else { exit(1) }
  data.append(10)
  FileHandle.standardOutput.write(data)
}
func end(_ message: String) -> Never {
  send(["error": message])
  exit(0)
}
func attr(_ node: AXUIElement, _ key: String) -> CFTypeRef? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(node, key as CFString, &value) == .success else { return nil }
  return value
}
func string(_ node: AXUIElement, _ key: String) -> String {
  return String(((attr(node, key) as? String) ?? "").prefix(120))
}
let directDuet = CommandLine.arguments.count == 3 && ["--duet-app","--duet-resume"].contains(CommandLine.arguments[1])
let resumeClaude = CommandLine.arguments.count == 3 && ["--claude-resume","--duet-resume"].contains(CommandLine.arguments[1])
let claudeApp = directDuet || resumeClaude || (CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--claude-app")
let resumeDot = CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--dot-resume"
let directDot = resumeDot || (CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--dot-app")
let conversationOnly = directDot || claudeApp || CommandLine.arguments.dropFirst().first == "--conversation"
let duetHome = "https://claude.ai/messages"
func documentURL(_ node: AXUIElement, _ key: String) -> String? {
  let value = attr(node, key)
  return (value as? URL)?.absoluteString ?? (value as? String)
}
func webDocument(_ win: AXUIElement) -> String? {
  var stack = [win]
  var urls = Set<String>()
  for _ in 0..<128 {
    guard let node = stack.popLast() else { break }
    let role = string(node, kAXRoleAttribute)
    if role == "AXWebArea" {
      guard let url = documentURL(node, kAXURLAttribute) ?? documentURL(node, kAXDocumentAttribute) else { return nil }
      urls.insert(url)
      continue
    }
    // Never use arbitrary links from a sidebar or a message as the active address.
    if role != "AXLink", let children = attr(node, kAXChildrenAttribute) as? [AXUIElement] {
      stack.append(contentsOf: children.prefix(128).reversed())
    }
  }
  guard stack.isEmpty, urls.count <= 1 else {return nil}
  return urls.first ?? documentURL(win, kAXDocumentAttribute)
}
func dotURL(_ value: String?) -> String? {
  guard let value, value.range(of:"^https://chatgpt[.]com/dots/[a-zA-Z0-9_-]{8,128}/?$", options:.regularExpression) != nil else { return nil }
  return value.hasSuffix("/") ? String(value.dropLast()) : value
}

// A Claude artifact changes the side panel, not the selected conversation.
// Strip only that exact panel parameter on a canonical personal chat URL.
func claudeChatURL(_ value: String) -> String? {
  let uuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
  let pattern = "^https://claude[.]ai/chat/" + uuid + "/?([?]artifact=" + uuid + ")?$"
  guard value.range(of: pattern, options: .regularExpression) != nil else { return nil }
  let base = String(value.prefix { $0 != "?" })
  return base.hasSuffix("/") ? String(base.dropLast()) : base
}

// Never bind a message link or an unselected sidebar item to the active conversation.
struct DotEvidence {
  var selected = Set<String>()
  var main = Set<String>()
  var editors = 0
  var mains = 0
  func resolve() -> String? {
    guard mains == 1, editors == 1, selected.count == 1, main == selected else { return nil }
    return selected.first
  }
}
func dotEditor(_ node: AXUIElement) -> Bool {
  [kAXTitleAttribute,kAXDescriptionAttribute,kAXPlaceholderValueAttribute].contains {
    let hint = string(node,$0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return ["message","메시지","send message","메시지 보내기"].contains(hint) ||
      (hint.contains("dot") && (hint.contains("message") || hint.contains("메시지")))
  }
}
func dotNavigation(_ node: AXUIElement) -> Bool {
  string(node,kAXRoleAttribute) == "AXNavigation" || string(node,kAXSubroleAttribute) == "AXLandmarkNavigation" ||
    ["Sidebar","사이드바"].contains(string(node,kAXTitleAttribute))
}
func dotMain(_ node: AXUIElement) -> Bool {
  string(node,kAXSubroleAttribute) == "AXLandmarkMain" || string(node,kAXRoleAttribute) == "AXMain"
}
func dotConversation(_ win: AXUIElement, direct: String? = nil) -> (address: String, root: AXUIElement)? {
  var root: AXUIElement?
  var evidence = DotEvidence()
  var pending = [(win,false,false)]
  let deadline = ProcessInfo.processInfo.systemUptime + 0.75
  var count = 0
  while let (node,nav,main) = pending.popLast() {
    count += 1
    guard count <= 900, ProcessInfo.processInfo.systemUptime < deadline, !duetDialog(node) else { return nil }
    let role = string(node,kAXRoleAttribute)
    if role == "AXStaticText" { continue }
    let inNav = nav || dotNavigation(node)
    let isMain = dotMain(node)
    let inMain = main || isMain
    if isMain && !inNav {
      // Electron can wrap a main landmark in an otherwise empty main.
      // Only collapse a single-child wrapper. Keep all URL evidence below.
      let children = attr(node,kAXChildrenAttribute) as? [AXUIElement] ?? []
      if children.count != 1 || !dotMain(children[0]) {
        evidence.mains += 1
        root = node
      }
    }
    if inNav && !inMain && (role == "AXLink" || role == "AXRow") &&
      (attr(node,kAXSelectedAttribute) as? Bool == true || string(node,"AXCurrent") == "page"),
      let address = dotURL(documentURL(node,kAXURLAttribute)) {
      evidence.selected.insert(address)
    }
    if inMain && !inNav && (isMain || role == "AXHeading" || role == "AXTextArea" || role == "AXTextField") {
      if (role == "AXTextArea" || role == "AXTextField") && dotEditor(node) { evidence.editors += 1 }
      for key in [kAXURLAttribute,kAXDocumentAttribute] {
        if let url = dotURL(documentURL(node,key)) { evidence.main.insert(url) }
      }
    }
    if role == "AXLink" || role == "AXHeading" || role == "AXTextArea" || role == "AXTextField" { continue }
    if let children = attr(node,kAXChildrenAttribute) as? [AXUIElement] {
      guard children.count <= 900 else { return nil }
      for child in children { pending.append((child,inNav,inMain)) }
    }
  }
  guard let root else { return nil }
  if let address = dotURL(direct) {
    guard evidence.mains == 1, evidence.editors == 1,
      evidence.selected.isSubset(of: [address]), evidence.main.isSubset(of: [address]) else { return nil }
    return (address,root)
  }
  guard let address = evidence.resolve() else {return nil}
  return (address,root)
}
func chatAddress(_ win: AXUIElement) -> String? {
  var pid: pid_t = 0
  guard AXUIElementGetPid(win, &pid) == .success,
    let program = NSRunningApplication(processIdentifier: pid),
    let bundle = program.bundleIdentifier,
    ["com.anthropic.claudefordesktop", "com.openai.codex"].contains(bundle),
    let document = webDocument(win) else {return nil}
  if bundle == "com.anthropic.claudefordesktop", let chat = claudeChatURL(document) { return chat }
  if bundle == "com.openai.codex", URL(string:document)?.lastPathComponent == "index.html" {
    return nativeDotChat(win,document)?.address
  }
  guard
    let url = URL(string: document), url.scheme == "https", url.user == nil, url.password == nil,
    url.port == nil, url.fragment == nil, url.query == nil
  else { return nil }
  if bundle == "com.anthropic.claudefordesktop" && url.host == "claude.ai" {
    if document == duetHome + "/" { return duetHome }
    return document
  }
  if bundle == "com.openai.codex" && url.host == "chatgpt.com" {
    if dotURL(document) != nil { return dotConversation(win,direct:document)?.address }
    return document
  }
  return nil
}
// Electron may keep /messages as the document URL while a modal replaces the entire chat.
func duetDialog(_ node: AXUIElement) -> Bool {
  ["AXApplicationDialog","AXApplicationAlertDialog","AXDialog"].contains(string(node,kAXSubroleAttribute))
    || string(node,kAXRoleAttribute) == "AXSheet"
}
func hasDuetDialog(_ win: AXUIElement) -> Bool {
  var pending=[win]
  let deadline=ProcessInfo.processInfo.systemUptime+0.6
  for _ in 0..<600 {
    guard let node=pending.popLast(), ProcessInfo.processInfo.systemUptime < deadline else { break }
    if duetDialog(node) {return true}
    pending.append(contentsOf:(attr(node,kAXChildrenAttribute) as? [AXUIElement] ?? []).suffix(200))
  }
  return false
}
func duetEditor(_ node: AXUIElement) -> Bool {
  let hints = [kAXDescriptionAttribute, kAXTitleAttribute, kAXPlaceholderValueAttribute]
  return hints.contains { key in
    let label = string(node,key).lowercased()
    return label.contains("claude duet") && (label.contains("메시지") || label.contains("message"))
  }
}
// Some ChatGPT releases expose only the shared Electron index document.
// The address below is local to one helper lifetime, never a web or cloud ID.
struct OrbitPane {
  let root: AXUIElement
  let editor: AXUIElement
  let profile: AXUIElement
  let name: String
  let sendButton: AXUIElement
}
func orbitPane(_ win: AXUIElement) -> OrbitPane? {
  var stack = [(win, false)]
  var roots = [AXUIElement](), fields = [AXUIElement](), buttons = [AXUIElement]()
  var profiles = [(AXUIElement,String)](), authors = Set<String>()
  var controls = 0, orbitLayout = false, visited = 0
  let until = ProcessInfo.processInfo.systemUptime + 1.5
  while let (node, inside) = stack.popLast() {
    visited += 1
    guard visited <= 2200, ProcessInfo.processInfo.systemUptime < until else { return nil }
    let role = string(node,kAXRoleAttribute)
    if role == "AXStaticText" { continue }
    let sub = string(node,kAXSubroleAttribute)
    if role == "AXSheet" || ["AXApplicationDialog","AXApplicationAlertDialog","AXDialog"].contains(sub) {return nil}
    if role == "AXNavigation" || sub == "AXLandmarkNavigation" || role == "AXLink" ||
      ["Sidebar","사이드바"].contains(string(node,kAXTitleAttribute)) ||
      attr(node,"AXHidden") as? Bool == true { continue }
    let landmark = role == "AXMain" || sub == "AXLandmarkMain"
    let main = inside || landmark
    if main && !inside { roots.append(node) }
    if main {
      // Never substitute a local binding for conflicting URL evidence.
      if landmark || ["AXHeading","AXTextArea","AXTextField"].contains(role),
        [kAXURLAttribute,kAXDocumentAttribute].contains(where: { dotURL(documentURL(node,$0)) != nil }) { return nil }
      var label = ""
      if role == "AXButton" || sub == "AXApplicationGroup" || sub == "AXDocumentArticle" {
        label = string(node,kAXDescriptionAttribute)
        if label.isEmpty { label = string(node,kAXTitleAttribute) }
      }
      if sub == "AXApplicationGroup" && ["dot 제어","dot controls"].contains(label.lowercased()) {controls += 1}
      if sub == "AXDocumentArticle" && !label.isEmpty {authors.insert(label)}
      if role == "AXTextArea" || role == "AXTextField" { fields.append(node) }
      if role == "AXButton" {
        if ["보내기","메시지 보내기","Send","Send message","Send Message"].contains(label) { buttons.append(node) }
        for suffix in ["의 프로필 열기","’s profile","'s profile"] where label.hasSuffix(suffix) {
          var name = String(label.dropLast(suffix.count))
          if name.hasPrefix("Open ") { name.removeFirst(5) }
          profiles.append((node,name))
        }
      }
      if !orbitLayout {
        orbitLayout = (attr(node,"AXDOMClassList") as? [String] ?? []).contains { $0.contains("--orbit-messages-content-x") }
      }
    }
    if let children = attr(node,kAXChildrenAttribute) as? [AXUIElement] {
      guard children.count <= 2200 else { return nil }
      for child in children { stack.append((child,main)) }
    }
  }
  guard roots.count == 1, controls == 1, orbitLayout,
    profiles.count == 1, let (profile,name) = profiles.first, !name.isEmpty, authors.contains(name),
    fields.count == 1, let editor = fields.first, dotEditor(editor),
    buttons.count == 1, let button = buttons.first,
    [editor,button,profile].allSatisfy({ n in attr(n,kAXWindowAttribute).map {CFEqual($0,win)} == true })
  else { return nil }
  return OrbitPane(root:roots[0],editor:editor,profile:profile,name:name,sendButton:button)
}
final class OrbitBinding {
  private var pinned: [(AXUIElement,OrbitPane,String)] = []
  func current(_ win: AXUIElement) -> OrbitPane? {
    pinned.first(where: {CFEqual($0.0,win)})?.1
  }
  func resolve(_ win: AXUIElement, _ pane: OrbitPane) -> String? {
    if let (_,prior,address) = pinned.first(where: {CFEqual($0.0,win)}) {
      guard CFEqual(prior.root,pane.root), CFEqual(prior.editor,pane.editor),
        CFEqual(prior.profile,pane.profile), prior.name == pane.name else { return nil }
      return address
    }
    let address = "neko-dot:" + UUID().uuidString.lowercased()
    pinned.append((win,pane,address))
    return address
  }
}
let orbitBinding = OrbitBinding()
func dotAddress(_ address: String?) -> String? {
  if let address, address.hasPrefix("neko-dot:"), UUID(uuidString:String(address.dropFirst(9))) != nil {return address}
  return dotURL(address)
}
func nativeDotChat(_ win: AXUIElement, _ document: String) -> (address:String,root:AXUIElement)? {
  if orbitBinding.current(win) == nil, let chat = dotConversation(win,direct:document) {return chat}
  guard URL(string:document)?.lastPathComponent == "index.html", let pane = orbitPane(win),
    let address = orbitBinding.resolve(win,pane) else {return nil}
  return (address,pane.root)
}
let globalControl = CommandLine.arguments.count >= 3 && CommandLine.arguments[1] == "--desktop"
func parentExecutable() -> URL? {
  var buffer = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
  let count = buffer.withUnsafeMutableBytes {
    proc_pidpath(getppid(), $0.baseAddress, UInt32($0.count))
  }
  guard count > 0 else { return nil }
  return URL(fileURLWithPath: String(cString: buffer)).resolvingSymlinksInPath()
}
if globalControl || claudeApp || directDot {
  guard let executable = Bundle.main.executableURL?.resolvingSymlinksInPath(),
    let parent = parentExecutable(),
    executable.deletingLastPathComponent().lastPathComponent == "Helpers",
    parent.path.hasPrefix(
      executable.deletingLastPathComponent().deletingLastPathComponent().path + "/")
  else { end("Launch Mac control from the installed \(productName) daemon.") }
}
let desktopKey = "NekoDesktopControl.v1"
let claudeKey = "NekoClaudeApp.v1"
let dotKey = "NekoDotApp.v1"
func grantKey(_ scope: String) -> String? {
  switch scope {
  case "dot": return dotKey
  case "claude": return claudeKey
  case "mac": return desktopKey
  default: return nil
  }
}
let requestScope = directDot ? "dot" : (claudeApp ? "claude" : "mac")
func hasGrant(_ store: UserDefaults, _ scope: String, _ pin: String) -> Bool {
  guard !pin.isEmpty, let key = grantKey(scope) else { return false }
  return store.string(forKey:key) == pin || store.string(forKey:desktopKey) == pin
}
// Personal helpers are restricted to the verified chat. The daemon checks
// the live manager role. Desktop and Claude sidebar still need a grant.
func permitsControl(_ store: UserDefaults, _ scope: String, _ pin: String, personal: Bool, accessible: Bool) -> Bool {
  guard accessible, pin.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else { return false }
  if personal { return scope == "dot" || scope == "claude" }
  return hasGrant(store, scope, pin)
}
// Preserve explicit stops from builds that used one pause bit for Claude and Duet.
let claudePausedKey = "NekoClaudePaused.v1"
let duetPausedKey = "NekoDuetPaused.v1"
func migrateDuetPause(_ store: UserDefaults) {
  if store.object(forKey:duetPausedKey) == nil {
    store.set(store.bool(forKey:claudePausedKey),forKey:duetPausedKey)
  }
}
let prefs = UserDefaults(suiteName: "sh.paseo.local.desktop-control")!
let owner = (globalControl || claudeApp || directDot) ? CommandLine.arguments[2] : ""
let dotPausedKey = "NekoDotPaused.v1"
migrateDuetPause(prefs)
let pausedKey = directDot ? dotPausedKey : (directDuet ? duetPausedKey : claudePausedKey)
let pendingKey = "NekoControlRequest.v1"
func authorized() -> Bool {
  permitsControl(prefs, requestScope, owner, personal: directDot || directDuet, accessible: AXIsProcessTrusted())
}
func pending() -> [String:String]? {
  guard let request = prefs.dictionary(forKey: pendingKey) as? [String:String],
    let expiry = Double(request["until"] ?? ""), expiry > Date().timeIntervalSince1970,
    let pin = request["pin"], pin.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
    let id = request["id"], UUID(uuidString: id) != nil,
    let scope = request["scope"], grantKey(scope) != nil else { return nil }
  return request
}
let captureKey = "NekoCaptureRequest.v1"
let screenAskedKey = "NekoCaptureRequested.v1"
// Share the request marker across helper restarts. It is never evidence of consent.
func requestScreenOnce(_ store: UserDefaults, preflight: () -> Bool, prompt: () -> Bool) -> Bool {
  if preflight() { return true }
  guard !store.bool(forKey:screenAskedKey) else { return false }
  store.set(true, forKey:screenAskedKey)
  return prompt() || preflight()
}
func liveCapture(_ store: UserDefaults, id: String, now: Double) -> Bool {
  guard UUID(uuidString: id) != nil,
    let req = store.dictionary(forKey: captureKey) as? [String:String],
    req["id"] == id, let expiry = Double(req["until"] ?? ""),
    expiry > now, expiry <= now + 72,
    let pin = req["pin"], hasGrant(store, "mac", pin),
    let pid = Int32(req["pid"] ?? ""), pid > 0, kill(pid,0) == 0
  else { return false }
  return true
}
let trusted = AXIsProcessTrusted()
if CommandLine.arguments.count >= 3 && CommandLine.arguments[1] == "--mac-access" {
  guard let executable = Bundle.main.executableURL?.resolvingSymlinksInPath(),
    let parent = parentExecutable(),
    parent.deletingLastPathComponent().lastPathComponent == "MacOS",
    parent.deletingLastPathComponent().deletingLastPathComponent() == executable.deletingLastPathComponent().deletingLastPathComponent()
  else { end("Invalid desktop parent") }
  let action = CommandLine.arguments[2]
  if action == "request-screen" {
    guard #available(macOS 14.0, *), trusted, CommandLine.arguments.count == 4 else { exit(0) }
    let id = CommandLine.arguments[3]
    func current() -> Bool { liveCapture(prefs, id:id, now:Date().timeIntervalSince1970) }
    guard current(), !CGPreflightScreenCaptureAccess() else { send(["openScreenSettings":false]); exit(0) }
    // A previous denial cannot be prompted again. Keep ordinary settings visits passive.
    if requestScreenOnce(prefs, preflight:CGPreflightScreenCaptureAccess, prompt:CGRequestScreenCaptureAccess) {
      send(["openScreenSettings":false]); exit(0)
    }
    send(["openScreenSettings":current() && !CGPreflightScreenCaptureAccess()])
    exit(0)
  }
  if action == "duet" || action == "open-dot" || action == "open-duet" {
    let dot = action == "open-dot"
    let id = dot ? "com.openai.codex" : "com.anthropic.claudefordesktop"
    func probe() -> String {
      if prefs.bool(forKey:dot ? dotPausedKey : duetPausedKey) { return "paused" }
      guard trusted else { return "access" }
      var results = [String]()
      for program in NSRunningApplication.runningApplications(withBundleIdentifier:id) {
        let target = AXUIElementCreateApplication(program.processIdentifier)
        AXUIElementSetMessagingTimeout(target,0.15)
        _ = AXUIElementSetAttributeValue(target,"AXManualAccessibility" as CFString,kCFBooleanTrue)
        for win in attr(target,kAXWindowsAttribute) as? [AXUIElement] ?? [] {
          let address = chatAddress(win)
          guard dot ? dotAddress(address) != nil : address == duetHome else {continue}
          if hasDuetDialog(win) {results.append("dialog")}
          else {results.append(attr(win,kAXMinimizedAttribute) as? Bool == true ? "minimized" : "ready")}
        }
      }
      return results.count > 1 ? "ambiguous" : results.first ?? "missing"
    }
    var state = probe()
    // Do not navigate a running account to another conversation when the
    // only visible evidence is an unreadable minimized window.
    let hasMinimized = NSRunningApplication.runningApplications(withBundleIdentifier:id).contains { program in
      let target = AXUIElementCreateApplication(program.processIdentifier)
      AXUIElementSetMessagingTimeout(target,0.15)
      return (attr(target,kAXWindowsAttribute) as? [AXUIElement] ?? []).contains { minimized($0) }
    }
    if !hasMinimized && state == "missing" && action.hasPrefix("open-"),
      let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier:id), Bundle(url:url)?.bundleIdentifier == id {
      let options = NSWorkspace.OpenConfiguration()
      options.activates = false
      if dot, let orbit = URL(string:"codex://orbit") {
        NSWorkspace.shared.open([orbit],withApplicationAt:url,configuration:options,completionHandler:nil)
      } else {
        NSWorkspace.shared.openApplication(at:url,configuration:options,completionHandler:nil)
      }
      let deadline = Date().addingTimeInterval(2.5)
      repeat {
        RunLoop.current.run(until:Date().addingTimeInterval(0.4))
        state = probe()
      } while state == "missing" && Date() < deadline
    }
    send([dot ? "dot" : "duet": state])
    exit(0)
  }

  if action == "allow" || action == "cancel" {
    guard let req = pending(), CommandLine.arguments.count == 4,
      req["id"] == CommandLine.arguments[3] else { end("Request changed") }
    if action == "allow" {
      guard trusted else { end("Accessibility required") }
      guard let scope = req["scope"], let key = grantKey(scope) else { end("Invalid permission") }
      prefs.set(req["pin"], forKey:key)
      prefs.removeObject(forKey: scope == "dot" ? dotPausedKey : pausedKey)
    }
    prefs.removeObject(forKey: pendingKey)
  } else if action == "revoke-dot" || action == "revoke-claude" {
    let scope = action == "revoke-dot" ? "dot" : "claude"
    prefs.removeObject(forKey:scope == "dot" ? dotKey : claudeKey)
    prefs.set(true, forKey:scope == "dot" ? dotPausedKey : pausedKey)
    if pending()?["scope"] == scope { prefs.removeObject(forKey:pendingKey) }
  } else if action == "revoke" {
    for key in [desktopKey, claudeKey, dotKey, pendingKey] { prefs.removeObject(forKey: key) }
    for key in [claudePausedKey, duetPausedKey, dotPausedKey] { prefs.set(true, forKey: key) }
  } else if action != "status" { end("Unknown access action") }
  let req = pending()
  var captureAvailable = false
  if #available(macOS 14.0, *) { captureAvailable = true }
  send(["screen":captureAvailable && CGPreflightScreenCaptureAccess(),"captureAvailable":captureAvailable,"accessibility":trusted, "desktop":prefs.string(forKey:desktopKey) != nil,
    "dotGranted":prefs.string(forKey:dotKey) != nil, "claude":prefs.string(forKey:claudeKey) != nil, "requestId":req?["id"] ?? "", "scope":req?["scope"] ?? ""])
  exit(0)
}
if resumeClaude && (!trusted || !authorized() || prefs.bool(forKey: pausedKey)) {
  // An unavailable OS grant can change while the daemon session stays alive.
  send(["paused": true, "explicitPause": prefs.bool(forKey: pausedKey)])
  exit(0)
}
if CommandLine.arguments.contains("--status") {
  send(["accessibility": trusted, "desktopEnabled": globalControl && authorized()])
  exit(0)
}
if globalControl || claudeApp || directDot {
  guard owner.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else { end("Missing coordinator") }
}
if directDot || directDuet {
  guard trusted else { end("mac_access_required: Enable Accessibility for \(productName).") }
  if resumeDot && prefs.bool(forKey: pausedKey) { end("Dot paused. Use connect_native to reconnect explicitly.") }
}
let needsGrant = (globalControl || (claudeApp && !directDuet)) && !hasGrant(prefs, requestScope, owner)
if !trusted || needsGrant {
  guard !resumeClaude && !resumeDot else { end("Permission unavailable") }
  let id = UUID().uuidString
  if needsGrant {
    guard pending() == nil else { end("Mac control setup already open") }
    prefs.set(["pin":owner,"scope":requestScope,"id":id,
      "until":String(Date().timeIntervalSince1970 + 72)], forKey:pendingKey)
  }
  if let url = URL(string:"paseo://settings/mac-control") { NSWorkspace.shared.open(url) }
  // Bound only the initial setup handshake, not the grant or connection.
  for _ in 0..<144 {
    if AXIsProcessTrusted() && (!needsGrant || authorized()) { break }
    if needsGrant && pending()?["id"] != id && !authorized() { end("Setup cancelled") }
    Thread.sleep(forTimeInterval: 0.5)
  }
  guard AXIsProcessTrusted(), !needsGrant || authorized() else {
    end("Open \(productName) settings to finish Mac control setup")
  }
}
// WindowServer is a discovery hint only. Only a real AX window can be selected.
func windowLabel(_ app: String, _ title: String, _ pid: pid_t, _ frame: CGRect?) -> String {
  var label = "\(app) · \(pid)"
  if let rect = frame?.integral {
    label += " · \(Int(rect.width))×\(Int(rect.height)) @ \(Int(rect.minX)),\(Int(rect.minY))"
  }
  return title.isEmpty ? label : label + " — " + title
}
func missingFrames(_ visible: [CGRect], _ known: [CGRect]) -> [CGRect] {
  var remaining = visible.map { $0.integral }
  for rect in known {
    if let index = remaining.firstIndex(of: rect.integral) { remaining.remove(at:index) }
  }
  return remaining
}
func visibleFrames() -> [pid_t:[CGRect]] {
  var result = [pid_t:[CGRect]]()
  let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements], kCGNullWindowID)
  for row in rows as? [[String:Any]] ?? [] {
    guard row[kCGWindowLayer as String] as? Int == 0,
      let pid = row[kCGWindowOwnerPID as String] as? pid_t,
      let raw = row[kCGWindowBounds as String] as? NSDictionary,
      let rect = CGRect(dictionaryRepresentation:raw), rect.width > 0, rect.height > 0 else { continue }
    result[pid,default:[]].append(rect)
  }
  return result
}
func desktopWindows(_ target: AXUIElement, _ pid: pid_t, _ visible: [CGRect], _ deadline: TimeInterval) -> [AXUIElement] {
  var windows = [AXUIElement]()
  func include(_ win: AXUIElement) {
    var owner: pid_t = 0
    guard AXUIElementGetPid(win,&owner) == .success, owner == pid,
      !windows.contains(where:{CFEqual($0,win)}), !minimized(win) else { return }
    windows.append(win)
  }
  func scan() {
    for win in attr(target,kAXWindowsAttribute) as? [AXUIElement] ?? [] { include(win) }
  }
  scan()
  guard !visible.isEmpty, !missingFrames(visible,windows.compactMap(bounds)).isEmpty,
    ProcessInfo.processInfo.systemUptime < deadline else { return windows }
  AXUIElementSetMessagingTimeout(target,0.65)
  scan()
  AXUIElementSetMessagingTimeout(target,0.2)
  for rect in missingFrames(visible,windows.compactMap(bounds)) {
    if ProcessInfo.processInfo.systemUptime >= deadline { break }
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(target,Float(rect.midX),Float(rect.midY),&hit) == .success,
      let node = hit else { continue }
    if string(node,kAXRoleAttribute) == kAXWindowRole {
      if bounds(node)?.integral == rect { include(node) }
    } else if let raw = attr(node,kAXWindowAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() {
      let win = raw as! AXUIElement
      if bounds(win)?.integral == rect { include(win) }
    }
  }
  return windows
}
func windowList() -> [(AXUIElement, String)] {
  var result: [(AXUIElement, String)] = []
  let visible = conversationOnly ? [:] : visibleFrames()
  let deadline = ProcessInfo.processInfo.systemUptime + 4
  for program in NSWorkspace.shared.runningApplications
  where program.activationPolicy == .regular
    && program.processIdentifier != ProcessInfo.processInfo.processIdentifier
  {
    let target = AXUIElementCreateApplication(program.processIdentifier)
    AXUIElementSetMessagingTimeout(target, 0.2)
    if claudeApp && program.bundleIdentifier != "com.anthropic.claudefordesktop" { continue }
    if conversationOnly {
      if directDot && program.bundleIdentifier != "com.openai.codex" {continue}
      if !directDot && !claudeApp, let target = CommandLine.arguments.dropFirst(2).first {
        let required = ["dot","chatgpt"].contains(target) ? "com.openai.codex" : "com.anthropic.claudefordesktop"
        if program.bundleIdentifier != required { continue }
      }
      guard ["com.anthropic.claudefordesktop","com.openai.codex"].contains(program.bundleIdentifier ?? "") else {continue}
      if ["com.openai.codex","com.anthropic.claudefordesktop"].contains(program.bundleIdentifier ?? "") {
        _ = AXUIElementSetAttributeValue(target, "AXManualAccessibility" as CFString, kCFBooleanTrue)
      }
    }
    let pid = program.processIdentifier
    let windows = conversationOnly ? (attr(target,kAXWindowsAttribute) as? [AXUIElement] ?? [])
      : desktopWindows(target,pid,visible[pid] ?? [],deadline)
    for win in windows {
      let title = string(win, kAXTitleAttribute)
      let name = program.localizedName ?? ""
      let label = conversationOnly ? "\(name) — \(title)" : windowLabel(name,title,pid,bounds(win))
      result.append((win,label))
    }
  }
  return result
}
func windowOwner(_ win: AXUIElement) -> pid_t? {
  var pid: pid_t = 0
  return AXUIElementGetPid(win,&pid) == .success ? pid : nil
}

struct WindowIdentity {
  let pid: pid_t
  let frame: CGRect
  let title: String
  var number: CGWindowID? = nil

  // Keep the displayed window binding. A missing ID must never fall through
  // to a newly opened window in the same place.
  func resolve(in rows: [WindowIdentity?]) -> (index:Int?, reason:String) {
    let owned = rows.indices.filter { rows[$0]?.pid == pid }
    guard !owned.isEmpty else { return (nil,"owner_not_visible") }
    let identified = owned.filter { number == nil || rows[$0]?.number == number }
    guard !identified.isEmpty else { return (nil,"window_id_changed") }
    let near = identified.filter { i in
      guard let row = rows[i] else { return false }
      return sameBounds(row.frame)
    }
    guard !near.isEmpty else { return (nil,"bounds_mismatch") }
    if number != nil {
      return near.count == 1 ? (near[0],"matched_id") : (nil,"duplicate_id")
    }
    let titled = near.filter { i in
      guard let other = rows[i]?.title else { return false }
      return title.isEmpty || other.isEmpty || other == title
    }
    guard !titled.isEmpty else { return (nil,"title_mismatch") }
    return titled.count == 1 ? (titled[0],"matched") : (nil,"multiple_windows")
  }
  func sameBounds(_ other:CGRect) -> Bool {
    abs(other.minX-frame.minX) <= 1 && abs(other.maxX-frame.maxX) <= 1
      && abs(other.minY-frame.minY) <= 1 && abs(other.maxY-frame.maxY) <= 1
  }
  // For picker UI only. The user must confirm the card before capture.
  // Chrome may append its profile name to just one of the two titles.
  func previewMatch(in rows: [WindowIdentity?]) -> Int? {
    if let exact = match(in:rows) { return exact }
    let matches = rows.indices.filter { i in
      guard let row = rows[i], row.pid == pid else { return false }
      return sameBounds(row.frame)
    }
    return matches.count == 1 ? matches[0] : nil
  }
  func match(in rows: [WindowIdentity?]) -> Int? {
    let matches = rows.indices.filter { i in
      guard let row = rows[i], row.pid == pid, row.frame.integral == frame.integral else { return false }
      return title.isEmpty || row.title.isEmpty || row.title == title
    }
    return matches.count == 1 ? matches[0] : nil
  }
}

@available(macOS 15.2, *)
final class DirectWindowPicker: NSObject, SCContentSharingPickerObserver {
  private var finished = false
  private var picked: WindowIdentity?
  func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
    DispatchQueue.main.async { self.finished = true }
  }
  func contentSharingPickerStartDidFailWithError(_ error: Error) {
    DispatchQueue.main.async { self.finished = true }
  }
  func contentSharingPicker(_ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter, for stream: SCStream?) {
    DispatchQueue.main.async {
      let windows = filter.includedWindows
      if windows.count == 1, let win = windows.first, let pid = win.owningApplication?.processID {
        self.picked = WindowIdentity(pid:pid,frame:win.frame,title:win.title ?? "",number:win.windowID)
      }
      self.finished = true
    }
  }
  @MainActor func choose() -> WindowIdentity? {
    let picker = SCContentSharingPicker.shared
    var config = SCContentSharingPickerConfiguration()
    config.allowedPickerModes = [.singleWindow]
    config.allowsChangingSelectedContent = false
    picker.defaultConfiguration = config
    picker.add(self)
    picker.isActive = true
    defer { picker.remove(self); picker.isActive = false }
    picker.present(using: .window)
    while !finished {
      if let event = NSApp.nextEvent(matching:.any,until:Date(timeIntervalSinceNow:0.05),inMode:.default,dequeue:true) {
        NSApp.sendEvent(event)
      }
    }
    return picked
  }
}



// MARK: - Single-window chooser
let shareMinutes = 30
func requestPickerScreen() -> Bool {
  requestScreenOnce(prefs, preflight:CGPreflightScreenCaptureAccess, prompt:CGRequestScreenCaptureAccess)
}

struct WindowCard: Identifiable {
  let id = UUID()
  let appName: String
  let title: String
  let subtitle: String
  let icon: NSImage?
  let identity: WindowIdentity?
  let detail: String
}

@MainActor final class WindowSelection: ObservableObject {
  @Published var cards = [WindowCard]()
  @Published var group: String? = nil
  @Published var selected: UUID?
  @Published var control = true
  @Published var notice = ""
  @Published var images = [UUID:NSImage]()
  private var previewNumbers = [UUID:CGWindowID]()
  func confirmedNumber(for card:WindowCard) -> CGWindowID? {
    guard let identity = card.identity else { return nil }
    // A local preview is evidence only when it belongs to a single AX card.
    let same = cards.filter { item in
      guard let row = item.identity else { return false }
      return identity.pid == row.pid && identity.sameBounds(row.frame)
    }
    return same.count == 1 ? previewNumbers[card.id] : nil
  }
  var visible: [WindowCard] { cards.filter { group == nil || $0.appName == group } }
  var selectedIndex: Int? { cards.firstIndex { $0.id == selected && (group == nil || group == $0.appName) } }
  var request: NSApplication.ModalResponse?
  var generation = UUID()
  var loading: Task<Void,Never>?
  @Published var allowPreview = false
  @Published var previewStatus = ""
  @Published var requestedAccess = false

  func updateAccess() {
    guard #available(macOS 14.0, *) else { return }
    let grant = CGPreflightScreenCaptureAccess()
    guard grant != allowPreview else { return }
    allowPreview = grant
    reloadPreviews()
  }
  // A shared window grants images of this window only, never desktop control.
  // Ask macOS once from the user's Share action, never from a remote tool retry.
  var openedSettings = false
  func openSettings() {
    if let url = URL(string:"x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
      NSWorkspace.shared.open(url)
    }
  }
  func prepareSharedWindow(preflight: () -> Bool = CGPreflightScreenCaptureAccess,
                           request: () -> Bool = requestPickerScreen,
                           settings: (() -> Void)? = nil) {
    guard #available(macOS 14.0, *), selectedIndex != nil else { return }
    if preflight() { allowPreview = true; return }
    let alreadyAsked = prefs.bool(forKey:screenAskedKey)
    if !requestedAccess {
      requestedAccess = true
      allowPreview = request()
    } else {
      allowPreview = false
    }
    if !allowPreview && !openedSettings && !alreadyAsked {
      openedSettings = true
      if let settings { settings() } else { openSettings() }
    }
  }
  func requestPreviews() {
    if !requestedAccess {
      requestedAccess = true
      if requestPickerScreen() {
        allowPreview = true
        reloadPreviews()
        return
      }
    }
    openedSettings = true
    openSettings()
  }

  func filter(_ name: String?) {
    selected = nil
    group = name
    notice = ""
    reloadPreviews()
  }
  func select(_ id: UUID) {
    selected = id
    notice = ""
  }
  func finish(_ action: NSApplication.ModalResponse) {
    if action == .OK && selectedIndex == nil { return }
    request = action
  }
  func clearPreviews() {
    loading?.cancel()
    generation = UUID()
    images.removeAll()
    previewNumbers.removeAll()
  }
  func accept(_ image:NSImage, for id:UUID, from batch:UUID, number:CGWindowID? = nil) {
    guard generation == batch else { return }
    previewNumbers[id] = number
    images[id] = image
  }
  func reloadPreviews() {
    clearPreviews()
    previewStatus = ""
    guard #available(macOS 14.0, *), allowPreview, !visible.isEmpty else { return }
    previewStatus = "미리보기 불러오는 중…"
    let batch = generation
    let items = visible
    loading = Task { [weak self] in
      guard let content = try? await SCShareableContent.excludingDesktopWindows(true,onScreenWindowsOnly:true),
        !Task.isCancelled else {
        if self?.generation == batch { self?.previewStatus = "화면 기록 권한을 확인한 뒤 새로고침해 주세요." }
        return
      }
      let windows = content.windows.filter { $0.isOnScreen && $0.windowLayer == 0 }
      let identities: [WindowIdentity?] = windows.map { win in
        guard let pid = win.owningApplication?.processID else { return nil }
        return WindowIdentity(pid:pid,frame:win.frame,title:win.title ?? "",number:win.windowID)
      }
      // One small, local still per window. Never send preview pixels over the broker.
      for item in items {
        if Task.isCancelled { return }
        guard let identity = item.identity, let index = identity.previewMatch(in:identities) else { continue }
        let target = windows[index]
        let config = SCStreamConfiguration()
        let scale = min(448 / max(1,target.frame.width),252 / max(1,target.frame.height))
        config.width = max(1,Int(target.frame.width * scale))
        config.height = max(1,Int(target.frame.height * scale))
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        let filter = SCContentFilter(desktopIndependentWindow:target)
        guard let cg = try? await SCScreenshotManager.captureImage(contentFilter:filter, configuration:config),
          !Task.isCancelled else { continue }
        self?.accept(NSImage(cgImage:cg,size:.zero),for:item.id,from:batch,number:target.windowID)
      }
      guard let self, self.generation == batch else { return }
      self.previewStatus = self.images.isEmpty ? "미리보기를 불러오지 못했어요. 새로고침해 주세요." : ""
    }
  }
}

struct WindowTile: View {
  let card: WindowCard
  let preview: NSImage?
  let chosen: Bool
  let accent: Color
  @State private var hovered = false
  var body: some View {
    VStack(alignment:.leading,spacing:9) {
      RoundedRectangle(cornerRadius:10)
        .fill(Color.primary.opacity(hovered ? 0.105 : 0.055))
        .aspectRatio(16/9,contentMode:.fit)
        .overlay {
          if let preview {
            Image(nsImage:preview).resizable().scaledToFit()
          } else if let icon = card.icon {
            Image(nsImage:icon).resizable().scaledToFit().frame(width:46,height:46)
          } else { Image(systemName:"macwindow").font(.largeTitle).foregroundStyle(.secondary) }
        }
        .clipShape(RoundedRectangle(cornerRadius:10))
        .overlay(RoundedRectangle(cornerRadius:10).strokeBorder(chosen ? accent : Color.primary.opacity(0.08),lineWidth:chosen ? 2 : 1))
        .overlay(alignment:.topTrailing) {
          if chosen {
            Image(systemName:"checkmark.circle.fill").font(.system(size:20)).symbolRenderingMode(.palette)
              .foregroundStyle(Color.white,Color(red:0.125,green:0.455,blue:0.29)).background(Circle().fill(accent)).padding(8)
          }
        }
      HStack(alignment:.top,spacing:7) {
        if let icon = card.icon {
          Image(nsImage:icon).resizable().scaledToFit().frame(width:17,height:17)
        }
        VStack(alignment:.leading,spacing:3) {
          Text(card.title).font(.system(size:13,weight:.medium)).truncationMode(.middle)
          Text(card.subtitle).font(.system(size:11)).foregroundStyle(Color.primary.opacity(0.68))
        }.lineLimit(1)
        Spacer(minLength:0)
      }.padding(.horizontal,2)
    }.contentShape(Rectangle()).onHover { hovered = $0 }
    .help(card.detail)
  }
}

struct WindowGrid: View {
  @ObservedObject var model: WindowSelection
  @Environment(\.colorScheme) private var scheme
  var accent: Color { scheme == .dark ? Color(red:0.486,green:0.796,blue:0.627) : green }
  var green: Color { Color(red:0.125,green:0.455,blue:0.29) }
  var body: some View {
    VStack(spacing:0) {
      HStack(spacing:12) {
        Text("공유할 창 선택").font(.system(size:18,weight:.semibold))
        Text(productName).font(.system(size:12)).foregroundStyle(.secondary)
        Spacer()
        if #available(macOS 15.2, *) {
          Button { model.finish(.continue) } label: { Label("화면에서 선택",systemImage:"cursorarrow.click") }
        }
        Button { model.finish(.stop) } label: { Image(systemName:"arrow.clockwise") }
          .help("새로고침").accessibilityLabel("새로고침").keyboardShortcut("r")
      }.padding(.bottom,16)
      HStack {
        Menu {
          Button("모든 앱") { model.filter(nil) }
          Divider()
          ForEach(Set(model.cards.map(\.appName)).sorted(),id:\.self) { name in
            Button { model.filter(name) } label: {
              if let icon = model.cards.first(where:{$0.appName == name})?.icon {
                Label { Text(name) } icon: { Image(nsImage:icon).resizable().frame(width:16,height:16) }
              } else { Text(name) }
            }
          }
        } label: { Text(model.group ?? "모든 앱").lineLimit(1) }.frame(maxWidth:210,alignment:.leading).fixedSize(horizontal:true,vertical:false)
        Text("창 \(model.visible.count)개").foregroundStyle(.secondary)
        Spacer()
        if !model.notice.isEmpty { Text(model.notice).foregroundStyle(.secondary).lineLimit(2) }
        else if #available(macOS 14.0, *), !model.allowPreview && model.images.isEmpty {
          Text("공유할 때 화면 기록 권한을 요청해요.").foregroundStyle(.secondary)
          Button(model.requestedAccess ? "설정 열기" : "미리보기 허용") { model.requestPreviews() }
        } else if !model.previewStatus.isEmpty {
          Text(model.previewStatus).foregroundStyle(.secondary)
        }
      }.font(.system(size:12)).padding(.bottom,14)
      Divider()
      ScrollViewReader { proxy in
        ScrollView {
          LazyVGrid(columns:Array(repeating:GridItem(.flexible(),spacing:14),count:3),spacing:18) {
            ForEach(model.visible) { card in
              Button { model.select(card.id) } label: {
                WindowTile(card:card,preview:model.images[card.id],chosen:model.selected == card.id,accent:accent)
              }.buttonStyle(.plain).id(card.id)
                .accessibilityLabel(card.title + ", " + card.subtitle)
                .accessibilityAddTraits(model.selected == card.id ? .isSelected : [])
            }
          }.padding(.vertical,14).padding(.horizontal,2)
        }.onAppear { if let id = model.selected { proxy.scrollTo(id,anchor:.center) } }
        .overlay { if model.visible.isEmpty { Text("선택할 창이 없어요. 창을 열고 새로고침해 주세요.").foregroundStyle(.secondary) } }
      }
      Divider()
      HStack(spacing:12) {
        HStack(spacing:0) {
          ForEach([true,false],id:\.self) { mode in
            Button { model.control = mode } label: {
              Text(mode ? "제어 허용" : "보기만")
                .font(.system(size:12,weight:.medium))
                .foregroundStyle(mode == model.control ? Color.primary : Color.secondary)
                .frame(width:78,height:26)
                .background(Capsule().fill(mode == model.control ? Color.primary.opacity(0.13) : Color.clear))
            }.buttonStyle(.plain).accessibilityAddTraits(mode == model.control ? .isSelected : [])
          }
        }.padding(3).background(Capsule().fill(Color.primary.opacity(0.06)))
          .disabled(model.selected == nil)
        Spacer()
        Button("취소") { model.finish(.cancel) }.keyboardShortcut(.cancelAction)
        Button { model.finish(.OK) } label: {
          Text(model.control ? "제어 허용" : "보기만 공유").font(.system(size:13,weight:.semibold)).foregroundStyle(.white)
            .frame(width:96,height:30).background(Capsule().fill(green)).opacity(model.selectedIndex == nil ? 0.4 : 1)
        }.buttonStyle(.plain)
          .keyboardShortcut(.defaultAction).disabled(model.selectedIndex == nil)
      }.controlSize(.large).padding(.top,14)
      Text(model.control ? "선택한 창의 텍스트와 화면(사진·무음 녹화)을 최대 \(shareMinutes)분간 공유하고 버튼 조작과 빈 입력란 작성을 허용해요." : "최대 \(shareMinutes)분간 선택한 창의 텍스트와 화면(사진·무음 녹화)을 모델에 공유해요. 창을 조작할 수는 없어요.")
        .font(.system(size:12)).foregroundStyle(.secondary).frame(maxWidth:.infinity,alignment:.leading).padding(.top,8)
    }.padding(.horizontal,22).padding(.vertical,18)
      .background(scheme == .dark ? Color(red:0.094,green:0.106,blue:0.102) : Color.white)
  }
}

@MainActor final class WindowChooser {
  let model = WindowSelection()
  var directSelection: (UUID,CGWindowID)?
  var rows: [(AXUIElement,String)] = []
  func refresh(_ identity: WindowIdentity? = nil) {
    directSelection = nil
    rows = windowList()
    let displays = NSScreen.screens.map { screen -> CGRect in
      let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
      return CGDisplayBounds(number?.uint32Value ?? CGMainDisplayID())
    }
    model.cards = rows.map { row in
      let pid = windowOwner(row.0) ?? 0
      let program = NSRunningApplication(processIdentifier:pid)
      let name = program?.localizedName ?? "앱"
      let title = attr(row.0,kAXTitleAttribute) as? String ?? ""
      let frame = bounds(row.0)?.integral
      var parts = [name]
      if let rect = frame {
        if displays.count > 1, let i = displays.firstIndex(where:{$0.contains(CGPoint(x:rect.midX,y:rect.midY))}) { parts.append("화면 \(i+1)") }
        parts.append("\(Int(rect.width))×\(Int(rect.height))")
      }
      let icon = program?.icon?.copy() as? NSImage
      icon?.size = NSSize(width:48,height:48)
      return WindowCard(appName:name,title:title.isEmpty ? name : title,subtitle:parts.joined(separator:" · "),icon:icon,
        identity:frame.map { WindowIdentity(pid:pid,frame:$0,title:title) },detail:row.1)
    }
    if #available(macOS 14.0, *) { model.allowPreview = CGPreflightScreenCaptureAccess() }
    if let identity {
      // The system picker identifies the exact SC window. Bind it to an AX
      // card only when the reverse mapping is unique.
      let cards = model.cards.map(\.identity)
      if let i = identity.previewMatch(in:cards) {
        if let number = identity.number { directSelection = (model.cards[i].id,number) }
        model.filter(model.cards[i].appName)
        model.select(model.cards[i].id)
      } else {
        model.filter(nil)
        model.notice = "창을 구분할 수 없어요. 목록에서 다시 선택해 주세요."
      }
    } else {
      model.filter(model.cards.contains(where:{$0.appName == model.group}) ? model.group : nil)
    }
  }
  func run() -> (AXUIElement,String,Bool,CGWindowID?) {
    let panel = NSWindow(contentRect:NSRect(x:0,y:0,width:746,height:574),styleMask:[.titled,.fullSizeContentView],backing:.buffered,defer:false)
    panel.title = "\(productName) · 공유할 창 선택"
    panel.titleVisibility = .hidden
    panel.titlebarAppearsTransparent = true
    panel.isMovableByWindowBackground = true
    panel.center()
    refresh()
    defer { model.clearPreviews(); panel.orderOut(nil) }
    while true {
      model.request = nil
      panel.contentView = NSHostingView(rootView:WindowGrid(model:model).frame(width:746,height:574))
      NSApp.activate(ignoringOtherApps:true)
      panel.makeKeyAndOrderFront(nil)
      var wasActive = panel.isKeyWindow
      while model.request == nil {
        if panel.isKeyWindow && !wasActive { model.updateAccess() }
        wasActive = panel.isKeyWindow
        if let event = NSApp.nextEvent(matching:.any,until:Date(timeIntervalSinceNow:0.05),inMode:.default,dequeue:true) {
          NSApp.sendEvent(event)
        }
        NSApp.updateWindows()
      }
      if model.request == .stop { refresh(); continue }
      if #available(macOS 15.2, *), model.request == .continue {
        panel.orderOut(nil)
        model.clearPreviews()
        refresh(DirectWindowPicker().choose())
        continue
      }
      guard model.request == .OK, let index = model.selectedIndex else { end("창 공유 취소") }
      let row = rows[index]
      model.prepareSharedWindow()
      if windowList().contains(where:{CFEqual($0.0,row.0) && $0.1 == row.1}) {
        let card = model.cards[index]
        let number = directSelection?.0 == card.id ? directSelection?.1 : model.confirmedNumber(for:card)
        return (row.0,row.1,model.control,number)
      }
      refresh()
      model.notice = "창이 변경됐어요. 다시 선택해 주세요."
    }
  }
}

var selectedCaptureNumber: CGWindowID?
let canPress: Bool
var window: AXUIElement
let menuLanguage = Locale.preferredLanguages.first?.split(separator:"-").first.map(String.init) ?? "en"
let stopTitle = [
  "ko":"연결 중지", "ja":"接続を停止", "zh":"断开连接", "es":"Desconectar",
  "fr":"Déconnecter", "pt":"Desconectar", "ar":"قطع الاتصال", "ru":"Отключить"
][menuLanguage] ?? "Disconnect"
var windowName = ""
var hasWindow = false
var attachedDot: String?
if directDot {
  // Never activate, navigate, open an app, or show a picker on an agent request.
  let candidates = windowList().compactMap { row -> (AXUIElement,String)? in
    guard let id = dotAddress(chatAddress(row.0)) else {return nil}
    return (row.0,id)
  }
  guard let match = candidates.first else {end("dot_unidentified: Open your personal Dot and check External agents. No confirmed conversation is accessible.")}
  guard candidates.count == 1 else {end("dot_ambiguous: Multiple Dot windows are open.")}
  guard !hasDuetDialog(match.0) else {end("dot_dialog_open: The chat is covered by a dialog.")}
  window = match.0
  windowName = "ChatGPT · Dot"
  if !resumeDot { prefs.removeObject(forKey: pausedKey) }
  attachedDot = match.1
  hasWindow = true
  canPress = true
} else if globalControl || claudeApp {
  canPress = true
  window = AXUIElementCreateSystemWide()
  windowName = "Mac"
  if claudeApp {
    if !resumeClaude { prefs.set(false,forKey: pausedKey) }
    let bundle = "com.anthropic.claudefordesktop"
    if !directDuet && !resumeClaude && NSRunningApplication.runningApplications(withBundleIdentifier: bundle).isEmpty,
       let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) {
      let options = NSWorkspace.OpenConfiguration()
      options.activates = false
      options.hides = true
      NSWorkspace.shared.openApplication(at: url, configuration: options, completionHandler: nil)
    }
    for _ in 0..<(directDuet || resumeClaude ? 1 : 60) {
      let candidates = windowList()
      let duet = directDuet ? candidates.first(where: { chatAddress($0.0) == duetHome }) : nil
      if let candidate = directDuet ? duet : candidates.first(where: { chatAddress($0.0)?.hasPrefix("https://claude.ai/") == true }) {
        window = candidate.0
        hasWindow = true
        break
      }
      Thread.sleep(forTimeInterval: 0.1)
    }
    guard hasWindow else { end("로그인된 Claude 앱 창을 찾지 못했습니다.") }
    windowName = "Claude · Duet"
  }
} else {
  let dialog = NSAlert()
  dialog.messageText = "\(productName) · 창 한 개 공유"
  dialog.informativeText = "선택한 창의 텍스트와 화면을 공유합니다. 사진과 무음 녹화가 가능합니다. 최대 \(shareMinutes)분 동안 공유합니다."
  dialog.addButton(withTitle: "취소")
  dialog.addButton(withTitle: "보기와 위치 안내")
  dialog.addButton(withTitle: "버튼 제어와 빈 입력란 작성 허용")
  if !conversationOnly {
    let choice = MainActor.assumeIsolated { WindowChooser().run() }
    window = choice.0
    windowName = choice.1
    canPress = choice.2
    selectedCaptureNumber = choice.3
    hasWindow = true
  } else {
    let picker = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 340, height: 26))
    picker.addItem(withTitle: "창을 선택하세요")
    let target = conversationOnly ? CommandLine.arguments.dropFirst(2).first : nil
    func matchingWindows() -> [(AXUIElement, String)] {
      windowList().filter { row in
        guard conversationOnly else { return true }
        guard let doc = chatAddress(row.0) else { return false }
        switch target {
        case "dot": return dotAddress(doc) != nil
        case "duet": return doc == duetHome || doc.hasPrefix("https://claude.ai/duet")
        case "chatgpt": return doc.hasPrefix("https://chatgpt.com/c/")
        case "claude": return doc.hasPrefix("https://claude.ai/chat/")
        default: return target == nil
        }
      }
    }
    var choices = matchingWindows()
    if let name = target, choices.isEmpty {
      let id = ["dot", "chatgpt"].contains(name) ? "com.openai.codex" : "com.anthropic.claudefordesktop"
      guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id),
        Bundle(url: url)?.bundleIdentifier == id else { end("요청한 앱이 설치되어 있지 않습니다.") }
      if !NSRunningApplication.runningApplications(withBundleIdentifier: id).isEmpty {
        let windows = windowList().filter { row in
          var pid: pid_t = 0
          return AXUIElementGetPid(row.0, &pid) == .success && NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == id
        }
        if windows.isEmpty { end("native_window_missing: 실행 중인 앱에 접근 가능한 창이 없습니다.") }
        if name == "dot", windows.contains(where: { webDocument($0.0).flatMap { URL(string:$0) }?.lastPathComponent == "index.html" }) {
          end("dot_app_shell: ChatGPT가 앱 공통 주소만 제공합니다. 개인 Dot 대화를 식별할 수 없습니다. 같은 연결을 반복하지 마세요.")
        }
        end("native_chat_unidentified: 요청한 대화 주소를 확인할 수 없습니다.")
      }
      let options = NSWorkspace.OpenConfiguration()
      options.activates = false
      options.hides = true
      NSWorkspace.shared.openApplication(at: url, configuration: options, completionHandler:nil)
      let deadline = Date().addingTimeInterval(12)
      while choices.isEmpty && Date() < deadline {
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        choices = matchingWindows()
      }
    }
    let originals = choices.map { conversationOnly ? chatAddress($0.0) : nil }
    if conversationOnly {
      guard !choices.isEmpty else { end("앱이 대화의 고유 주소를 제공하지 않습니다. 연결되지 않았습니다.") }
      dialog.messageText = "\(productName) · 대화 한 개 연결"
      dialog.informativeText =
        "선택한 대화에서만 화면 문구를 읽고, 입력을 허용하면 메시지도 보낼 수 있습니다. 시간 제한 없이 연결되며 대화가 바뀌거나 중지를 누르면 종료됩니다."
    }
    for (i, row) in choices.enumerated() { picker.addItem(withTitle: "\(i+1). \(row.1)") }
    dialog.accessoryView = picker
    app.activate(ignoringOtherApps: true)
    let answer = dialog.runModal()
    let offset = picker.indexOfSelectedItem - 1
    guard choices.indices.contains(offset),
      answer == .alertSecondButtonReturn || answer == .alertThirdButtonReturn
    else { end("창 공유 취소") }
    guard !conversationOnly || originals[offset] == chatAddress(choices[offset].0) else {
      end("선택 중 대화가 변경되었습니다.")
    }
    canPress = answer == .alertThirdButtonReturn
    window = choices[offset].0
    windowName = choices[offset].1
    hasWindow = true
  }
}
var boundChat = conversationOnly ? chatAddress(window) : nil
if directDuet && boundChat != duetHome { end("Duet conversation changed") }
if directDot && boundChat != attachedDot { end("Dot conversation changed") }
if conversationOnly && boundChat == nil { end("대화가 변경되었습니다.") }
var snapshotTitle = string(window, kAXTitleAttribute)
let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
let menu = NSMenu()
let connectionTitle = productName
statusItem.button?.image = NSImage(systemSymbolName: conversationOnly ? "bubble.left.and.bubble.right" : "display", accessibilityDescription: connectionTitle)
if statusItem.button?.image == nil { statusItem.button?.title = "N" }
statusItem.button?.toolTip = connectionTitle
menu.addItem(withTitle: connectionTitle, action: nil, keyEquivalent: "")
let label = menu.addItem(withTitle: windowName, action: nil, keyEquivalent: "")
menu.addItem(.separator())
let stop = menu.addItem(withTitle: stopTitle, action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
stop.target = app
final class Revoke: NSObject {
  @MainActor @objc func stopSharing() { Controls.finishAndExit() }
  @MainActor @objc func pause() {
    if authorized() { prefs.set(true, forKey: pausedKey) }
    NSApplication.shared.terminate(nil)
  }
  @MainActor @objc func settings() {
    if let url = URL(string: "paseo://settings/mac-control") { NSWorkspace.shared.open(url) }
  }
}
let revoker = Revoke()
if !conversationOnly { stop.target = revoker; stop.action = #selector(Revoke.stopSharing) }
if claudeApp || directDot {
  stop.target = revoker
  stop.action = #selector(Revoke.pause)
}
if globalControl || claudeApp {
  let configure = menu.addItem(withTitle: "\(productName)…", action: #selector(Revoke.settings), keyEquivalent: "")
  configure.target = revoker
}
statusItem.menu = menu
let ring = NSPanel(
  contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
  defer: false)
ring.level = .floating
ring.isOpaque = false
ring.backgroundColor = .clear
ring.ignoresMouseEvents = true
ring.contentView?.wantsLayer = true
ring.contentView?.layer?.borderWidth = 3
ring.contentView?.layer?.borderColor = NSColor.systemOrange.cgColor
var hide: Timer?
func windowCaptureStatus() -> String {
  guard #available(macOS 14.0, *) else { return "requires_macos_14" }
  return CGPreflightScreenCaptureAccess() ? "ready" : "permission_required"
}
func bounds(_ node: AXUIElement) -> CGRect? {
  guard let p = attr(node, kAXPositionAttribute), let s = attr(node, kAXSizeAttribute),
    CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID()
  else { return nil }
  var point = CGPoint.zero
  var size = CGSize.zero
  guard AXValueGetValue(p as! AXValue, .cgPoint, &point),
    AXValueGetValue(s as! AXValue, .cgSize, &size)
  else { return nil }
  return CGRect(origin: point, size: size)
}
func minimized(_ win: AXUIElement) -> Bool { attr(win, kAXMinimizedAttribute) as? Bool == true }
func valid() -> Bool {
  (!(claudeApp || directDot) || (AXIsProcessTrusted() && authorized())) && (!conversationOnly || (boundChat != nil && chatAddress(window) == boundChat && (dotAddress(boundChat) == nil || !hasDuetDialog(window))))
    && attr(window, kAXRoleAttribute) as? String == kAXWindowRole
    && (conversationOnly || !minimized(window))
    && ((attr(window, "AXSheets") as? [AXUIElement]) ?? []).isEmpty
}
func personalInputInBackground(_ win: AXUIElement) -> Bool {
  if minimized(win) { return true }
  var pid: pid_t = 0
  guard AXUIElementGetPid(win, &pid) == .success,
        let front = NSWorkspace.shared.frontmostApplication else { return false }
  return front.processIdentifier != pid
}
func supportsPress(_ node: AXUIElement) -> Bool {
  var names: CFArray?
  return AXUIElementCopyActionNames(node, &names) == .success &&
    (names as? [String])?.contains(kAXPressAction) == true
}
// A minimized electron window can omit geometry. The AX control and its
// containing window must still match. A zero rect is never used for a click.
func conversationRect(background: Bool, sameWindow: Bool, hidden: Bool,
                      frame: CGRect?, rect: CGRect?) -> CGRect? {
  if hidden {return nil}
  if background {return sameWindow ? .zero : nil}
  guard let frame, let rect, !rect.isEmpty, frame.contains(rect) else {return nil}
  return rect
}
// Electron may omit AXPress on a working Send button. Only attempt
// this on the verified personal composer after our own draft was read back.
func personalSendCandidate(_ role: String, _ text: String, _ hasDraft: Bool, _ sameWindow: Bool) -> Bool {
  hasDraft && sameWindow && role == "AXButton" &&
    ["Send", "Send message", "Send Message", "메시지 보내기", "보내기"].contains(text)
}
// Never upscale a one-point-per-pixel source to the screenshot ceiling.
func requiresTabInput(_ bundle:String?, front:Bool, selected:Bool) -> Bool {
  guard let bundle, ["com.google.Chrome","org.chromium.Chromium"].contains(bundle) else { return false }
  return !front || !selected
}
func movieSize(_ size: CGSize, scale: CGFloat) -> CGSize {
  guard size.width.isFinite, size.height.isFinite, size.width > 0, size.height > 0 else { return .zero }
  let ratio = min(max(1,scale), 1600 / max(size.width,size.height))
  return CGSize(width:max(2,floor(size.width * ratio / 2)*2),
                height:max(2,floor(size.height * ratio / 2)*2))
}
func destinationMatches(_ label:String, before:String?, after:String?) -> Bool {
  func normalize(_ text:String) -> String {
    text.split(whereSeparator: { $0.isWhitespace }).joined(separator:" ").lowercased()
  }
  guard let before, let after, !label.isEmpty, label.count < 120, after.count < 120 else { return false }
  let target = normalize(label)
  return !target.isEmpty && normalize(before) != target && normalize(after) == target
}
func webPressResult(_ ref:String, dispatched:Bool, changed:Bool, contentChanged:Bool = false,
                    destination:Bool = false) -> [String:Any] {
  // A navigation signal is evidence, never a claim that the requested task succeeded.
  ["ref":ref,"dispatched":dispatched,"navigationObserved":dispatched && changed,"contentChangeObserved":dispatched && (contentChanged || destination),
   "destinationObserved":dispatched && destination,"unconfirmed":!(dispatched && destination),"refreshRequired":true,"retryAutomatically":false]
}
// Construct a window-addressed AppKit event, then restore Quartz screen coordinates.
// The pointer hint fields alone do not set the NSWindow receiving a posted event.
func chromeMousePair(_ number: CGWindowID, _ frame: CGRect, _ point: CGPoint) -> [CGEvent]? {
  guard number != 0, frame.contains(point) else { return nil }
  let local = CGPoint(x:point.x - frame.minX, y:frame.maxY - point.y)
  // AppKit discards the local point on cross-process delivery (often -1,-1).
  // This optional CoreGraphics SPI uses top-left window coordinates. Never
  // substitute an untargeted click if the running OS lacks it.
  guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern:-2), "CGEventSetWindowLocation") else { return nil }
  let setLocal = unsafeBitCast(symbol, to:(@convention(c) (CGEvent, CGPoint) -> Void).self)
  let now = ProcessInfo.processInfo.systemUptime
  var pair = [CGEvent]()
  for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
    guard let event = NSEvent.mouseEvent(with:type, location:local, modifierFlags:[],
      timestamp:now, windowNumber:Int(number), context:nil, eventNumber:1, clickCount:1,
      pressure:type == .leftMouseDown ? 1 : 0)?.cgEvent else { return nil }
    event.location = point
    setLocal(event,CGPoint(x:local.x,y:point.y-frame.minY))
    event.flags = []
    event.setIntegerValueField(.mouseEventClickState,value:1)
    event.setIntegerValueField(.mouseEventWindowUnderMousePointer,value:Int64(number))
    event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent,value:Int64(number))
    guard NSEvent(cgEvent:event)?.windowNumber == Int(number) else { return nil }
    pair.append(event)
  }
  return pair
}
struct Item {
  let node: AXUIElement
  let role: String
  let text: String
  let rect: CGRect
}
var refs = [String: Item]()
@MainActor enum Controls {
  static func isBlank(_ value: String, _ node: AXUIElement) -> Bool {
    if value.isEmpty { return true }
    guard directDot, boundChat?.hasPrefix("neko-dot:") == true,
      ["메시지 보내기\n","Send message\n","\n"].contains(value),
      let pane = orbitPane(window), CFEqual(pane.editor,node),
      orbitBinding.resolve(window,pane) == boundChat,
      attr(pane.sendButton,kAXEnabledAttribute) as? Bool == false else {return false}
    return true
  }
  static func draftEquals(_ value: String?, _ expected: String) -> Bool {
    value == expected || (directDot && boundChat?.hasPrefix("neko-dot:") == true && value == expected + "\n")
  }
  static func emptyEditor(_ node: AXUIElement) -> Bool {
    guard canPress, string(node, kAXSubroleAttribute) != "AXSecureTextField",
      attr(node, kAXEnabledAttribute) as? Bool == true,
      let value = attr(node, kAXValueAttribute) as? String, isBlank(value,node)
    else { return false }
    var writable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(node, kAXValueAttribute as CFString, &writable)
      == .success && writable.boolValue
  }
  static func collect() -> [Item] {
    guard valid() else { end("대상 창이 변경되었습니다. 다시 선택해 주세요.") }
    var items = [Item]()
    let personalDuet = boundChat == duetHome
    let personalDot = dotAddress(boundChat) != nil
    let background = (personalDot || personalDuet) && minimized(window)
    let frame = background ? nil : bounds(window)
    func itemRect(_ node: AXUIElement) -> CGRect? {
      let sameWindow = background && (attr(node,kAXWindowAttribute).map { CFEqual($0,window) } ?? false)
      return conversationRect(background:background,sameWindow:sameWindow,
        hidden:background && attr(node,"AXHidden") as? Bool == true,
        frame:frame,rect:background ? nil : bounds(node))
    }
    var pending = [window]
    // valid() just revalidated the pinned window, profile and editor.
    if personalDot, let pane = orbitBinding.current(window) {
      pending = [pane.root]
    } else if personalDot {
      guard let document = webDocument(window),
        let chat = nativeDotChat(window,document), chat.address == boundChat
      else { end("Dot conversation changed") }
      pending = [chat.root]
    }
    let deadline = ProcessInfo.processInfo.systemUptime + 1.5
    for _ in 0..<600 {
      guard let node = pending.popLast(), items.count < (conversationOnly ? 200 : 100),
        ProcessInfo.processInfo.systemUptime < deadline
      else { break }
      let role = string(node, kAXRoleAttribute)
      if personalDot && (dotNavigation(node) || role == "AXLink" || role == "AXHeading") {continue}
      if personalDuet && dotNavigation(node) { continue }
      if background && attr(node,"AXHidden") as? Bool == true {continue}
      if role == "AXTextField" || role == "AXTextArea"
        || string(node, kAXSubroleAttribute) == "AXSecureTextField"
      {
        if role == "AXTextField" || role == "AXTextArea", !personalDuet || duetEditor(node), !personalDot || dotEditor(node),
          !claudeApp || personalDuet || [kAXDescriptionAttribute,kAXTitleAttribute,kAXPlaceholderValueAttribute].contains(where: {
            let hint = string(node, $0).lowercased()
            return hint.contains("claude") && ["message", "prompt", "reply", "메시지", "프롬프트", "답장"].contains(where: { hint.contains($0) })
          }), emptyEditor(node),
          let rect = itemRect(node)
        {
          let hint = string(node, kAXPlaceholderValueAttribute)
          items.append(
            Item(node: node, role: (personalDuet || personalDot || claudeApp) ? "AXTextArea" : role, text: hint.isEmpty ? "빈 입력란" : hint, rect: rect))
        }
        continue
      }
      if let children = attr(node, kAXChildrenAttribute) as? [AXUIElement] {
        if personalDuet { pending.append(contentsOf: children.suffix(200)) }
        else {pending.append(contentsOf: children.prefix(200).reversed())}
      }
      let title = string(node, kAXTitleAttribute)
      let text =
        title.isEmpty
        ? string(node, role == "AXStaticText" ? kAXValueAttribute : kAXDescriptionAttribute) : title
      if !text.isEmpty, let rect = itemRect(node),
        !CFEqual(node, window)
      {
        items.append(Item(node: node, role: role, text: text, rect: rect))
      }
    }
    if personalDuet {items.reverse()}
    return items
  }
  static var personal: Bool {
    conversationOnly && (boundChat == duetHome || dotAddress(boundChat) != nil)
  }
  static func personalDraftButton(_ item: Item) -> Bool {
    guard personal, let (field,expected) = draft,
      draftMinimized == snapshotMinimized, (boundChat == duetHome ? duetEditor(field) : dotEditor(field)),
      let parent = attr(field,kAXWindowAttribute), CFEqual(parent,window),
      let owner = attr(item.node,kAXWindowAttribute) else { return false }
    return personalSendCandidate(item.role,item.text,draftEquals(attr(field,kAXValueAttribute) as? String,expected),
      CFEqual(owner,window))
  }
  static func pressable(_ item: Item) -> Bool {
    canPress
      && (!personal || item.role != "AXButton" || supportsPress(item.node) || personalDraftButton(item))
      && [
        "AXButton", "AXCheckBox", "AXRadioButton", "AXLink", "AXMenuButton", "AXPopUpButton",
        "AXRow",
      ].contains(item.role)
      && attr(item.node, kAXEnabledAttribute) as? Bool == true
  }
  static var snapshotMinimized = false
  static var draftMinimized = false
  static func canOperateChat() -> Bool {
    if personal && !personalInputInBackground(window) { return false }
    if directDot && (!authorized() || !AXIsProcessTrusted()) { return false }
    let hidden = minimized(window)
    return hidden == snapshotMinimized && (!hidden || (canPress && conversationOnly &&
      (boundChat == duetHome || dotAddress(boundChat) != nil) && !hasDuetDialog(window)))
  }
  static func snapshot() {
    snapshotMinimized = minimized(window)
    refs.removeAll()
    snapshotTitle = string(window, kAXTitleAttribute)
    if boundChat == duetHome && hasDuetDialog(window) {
      send(["title":"Duet","controls":[],"controlAllowed":false,"dialog":true,"address":duetHome])
      return
    }
    let controls = collect()
    let list: [[String: Any]] = controls.map { item in
      let id = UUID().uuidString
      refs[id] = item
      var row: [String: Any] = [
        "ref": id, "role": item.role, "text": item.text, "canPress": pressable(item),
      ]
      if item.role == "AXTextField" || item.role == "AXTextArea" { row["canFill"] = true }
      if item.role == "AXCheckBox", let value = attr(item.node, kAXValueAttribute) as? NSNumber {
        row["checked"] = value
      }
      return row
    }
    guard valid() else { end("대화가 변경되었습니다.") }
    let background = snapshotMinimized && canOperateChat() &&
      (draft != nil || list.filter { $0["canFill"] as? Bool == true }.count == 1)
    var result: [String:Any] = [
      "title": snapshotTitle, "controls": list, "controlAllowed": canPress && (!conversationOnly || canOperateChat()) && (!snapshotMinimized || background),
      "minimized":snapshotMinimized,"backgroundInput":background,
      "address": boundChat ?? "",
    ]
    if !conversationOnly { result["windowCapture"] = windowCaptureStatus() }
    send(result)
  }
  static var draft: (AXUIElement, String)?
  static var available = [String: (AXUIElement, String)]()
  // Chrome can acknowledge AXPress without delivering a DOM event. Send exactly
  // one targeted pair only if the same web control is in the selected window. Never hit-test the user's foreground app.
  static func ancestor(_ node:AXUIElement, matches:(AXUIElement)->Bool) -> Bool {
    var current = node
    for _ in 0..<32 {
      if matches(current) { return true }
      if CFEqual(current,window) { break }
      guard let parent = attr(current,kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
      current = parent as! AXUIElement
    }
    return false
  }
  static func chromeWindowNumber(_ pid:pid_t) -> CGWindowID? {
    guard let frame = bounds(window),
      let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements], kCGNullWindowID) as? [[String:Any]]
      else { return nil }
    let candidates = rows.compactMap { row -> WindowIdentity? in
      guard row[kCGWindowOwnerPID as String] as? pid_t == pid,
        row[kCGWindowLayer as String] as? Int == 0,
        let id = row[kCGWindowNumber as String] as? CGWindowID,
        let raw = row[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation:raw) else { return nil }
      return WindowIdentity(pid:pid,frame:rect,title:"",number:id)
    }
    let target = WindowIdentity(pid:pid,frame:frame,title:"",number:selectedCaptureNumber)
    guard let index = target.resolve(in:candidates).index else { return nil }
    return candidates[index].number
  }
  // Observe SPA state without returning page text or interpreting unrelated changes as success.
  static func webState(_ node: AXUIElement) -> [String]? {
    guard let owner = attr(node,kAXWindowAttribute), CFEqual(owner,window) else { return nil }
    return ["AXSelected","AXExpanded","AXCurrent","AXValue"].map { key in
      if let value = attr(node,key) as? NSNumber { return value.stringValue }
      return attr(node,key) as? String ?? ""
    }
  }
  // Stay in the clicked document. A sidebar label, tooltip, toast or unrelated
  // DOM mutation is not evidence that the requested view opened.
  static func navigationArea(_ node: AXUIElement) -> AXUIElement? {
    var area: AXUIElement?
    var navigation = string(node,kAXRoleAttribute) == "AXTab"
    _ = ancestor(node) { parent in
      let role = string(parent,kAXRoleAttribute)
      if role == "AXTabGroup" || string(parent,kAXSubroleAttribute) == "AXLandmarkNavigation" { navigation = true }
      if role != "AXWebArea" { return false }
      if navigation { area = parent }
      return true
    }
    return area
  }
  static func mainHeading(_ area: AXUIElement) -> String? {
    guard let owner = attr(area,kAXWindowAttribute), CFEqual(owner,window),
          let frame = bounds(area) else { return nil }
    let limit = ProcessInfo.processInfo.systemUptime + 0.2
    var stack = [(area,false,false)]
    for _ in 0..<180 {
      guard ProcessInfo.processInfo.systemUptime < limit else { return nil }
      guard let (node,inMain,inHeader) = stack.popLast() else { return "" }
      let role = string(node,kAXRoleAttribute)
      let sub = string(node,kAXSubroleAttribute)
      if ["AXLandmarkNavigation","AXLandmarkComplementary","AXLandmarkBanner","AXApplicationAlert","AXApplicationStatus"].contains(sub)
          || ["AXButton","AXLink","AXTextField","AXTextArea","AXMenu","AXDialog"].contains(role)
          || (role == "AXWebArea" && !CFEqual(node,area)) || attr(node,"AXHidden") as? Bool == true { continue }
      let main = inMain || sub == "AXLandmarkMain"
      let header = inHeader || (main && sub == "AXSectionHeader") || role == "AXHeading"
      if header && (role == "AXStaticText" || role == "AXHeading"),
         let rect = bounds(node), !rect.isEmpty, frame.intersects(rect) {
        let title = string(node,kAXTitleAttribute)
        let value = title.isEmpty ? string(node,kAXValueAttribute) : title
        if !value.isEmpty { return value }
      }
      let children = attr(node,kAXChildrenAttribute) as? [AXUIElement] ?? []
      guard children.count <= 180 else { return nil }
      stack.append(contentsOf: children.reversed().map { ($0,main,header) })
    }
    return nil
  }
  // A targeted mouse-down can still activate Chromium. A different window
  // in the same Chrome process must also keep its focus.
  static func deferBackgroundChromeInput(_ ref:String, press:Item? = nil) -> Bool {
    var pid:pid_t = 0
    guard !conversationOnly, AXUIElementGetPid(window,&pid) == .success,
      let app = NSRunningApplication(processIdentifier:pid) else { return false }
    let front = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
    let focused = attr(AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute)
    guard requiresTabInput(app.bundleIdentifier,front:front,selected:focused.map { CFEqual($0,window) } ?? false) else { return false }
    refs.removeAll()
    var result:[String:Any] = ["ref":ref,"dispatched":false,"reason":"background_chrome_use_connected_tab",
          "nextAction":"Use browser_list_tabs and the matching connected Chrome tab for background input. If unavailable, keep recording without activating the window. Never bring it forward.",
          "retryAutomatically":false,"refreshRequired":true]
    // Follow the selected control, not the first web area in the Chrome UI.
    var pageAddress:String?
    if let item = press, valid(), pressable(item), !item.text.isEmpty, item.text.count < 120,
      ["AXButton","AXLink"].contains(item.role), !item.rect.isEmpty,
      let owner = attr(item.node,kAXWindowAttribute), CFEqual(owner,window),
      ancestor(item.node,matches:{ node in
        guard string(node,kAXRoleAttribute) == "AXWebArea" else { return false }
        pageAddress = documentURL(node,kAXURLAttribute) ?? documentURL(node,kAXDocumentAttribute)
        return true
      }),
      let page = pageAddress, let url = URL(string:page),
      ["http","https"].contains(url.scheme), url.user == nil, url.password == nil,
      let host = url.host, let scheme = url.scheme, let frame = bounds(window) {
      result["_chromeOrigin"] = scheme + "://" + host + (url.port.map { ":\($0)" } ?? "")
      result["_chromeTarget"] = [
        "digest":SHA256.hash(data:Data(page.utf8)).map { String(format:"%02x",$0) }.joined(),
        "role":item.role == "AXButton" ? "button":"link", "name":item.text,
        "x":Int(frame.minX.rounded()), "y":Int(frame.minY.rounded()),
        "width":Int(frame.width.rounded()), "height":Int(frame.height.rounded())] as [String:Any]
    }
    send(result)
    return true
  }
  static func handleChromePress(_ item: Item, _ ref:String) -> Bool {
    var pid:pid_t = 0
    guard !conversationOnly, AXUIElementGetPid(window,&pid) == .success,
      let app = NSRunningApplication(processIdentifier:pid),
      ["com.google.Chrome","org.chromium.Chromium"].contains(app.bundleIdentifier ?? ""),
      ancestor(item.node,matches:{string($0,kAXRoleAttribute) == "AXWebArea"}) else { return false }
    refs.removeAll()
    let before = webDocument(window)
    let initial = webState(item.node)
    let area = navigationArea(item.node)
    let originalHeading = area.flatMap(mainHeading)
    let point = CGPoint(x:item.rect.midX,y:item.rect.midY)
    var hit: AXUIElement?
    guard valid(), !item.rect.isEmpty, let number = chromeWindowNumber(pid),
      attr(item.node,kAXEnabledAttribute) as? Bool != false,
      AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(pid),Float(point.x),Float(point.y),&hit) == .success,
      let hit, ancestor(hit,matches:{CFEqual($0,item.node)}),
      let owner = attr(item.node,kAXWindowAttribute), CFEqual(owner,window),
      bounds(item.node) == item.rect,
      let frame = bounds(window),
      bounds(window) == frame,
      valid(), chromeWindowNumber(pid) == number, string(window,kAXTitleAttribute) == snapshotTitle else {
        var result = webPressResult(ref,dispatched:false,changed:false)
        result["reason"] = "web_window_or_control_changed"
        send(result); return true
    }
    guard let pair = chromeMousePair(number,frame,point) else {
      var result = webPressResult(ref,dispatched:false,changed:false)
      result["reason"] = "window_input_unavailable_use_connected_tab"
      send(result); return true
    }
    if deferBackgroundChromeInput(ref,press:item) { return true }
    for event in pair {
      event.setIntegerValueField(.eventTargetUnixProcessID,value:Int64(pid))
      event.postToPid(pid)
    }
    let deadline = ProcessInfo.processInfo.systemUptime + 1.2
    var destination = false
    var nextHeadingCheck = 0.0
    var contentChanged = false
    var changed = false
    repeat {
      RunLoop.current.run(until:Date(timeIntervalSinceNow:0.08))
      guard valid() else { break }
      if let initial, let current = webState(item.node), initial != current { contentChanged = true }
      if let area, let originalHeading, ProcessInfo.processInfo.systemUptime >= nextHeadingCheck {
        destination = destinationMatches(item.text,before:originalHeading,after:mainHeading(area))
        nextHeadingCheck = ProcessInfo.processInfo.systemUptime + 0.2
      }
      if string(window,kAXTitleAttribute) != snapshotTitle { changed = true; break }
      if let before, let after = webDocument(window), before != after { changed = true; break }
    } while !destination && ProcessInfo.processInfo.systemUptime < deadline
    destination = destination && valid() && chromeWindowNumber(pid) == number
    send(webPressResult(ref,dispatched:true,changed:changed,contentChanged:contentChanged,destination:destination))
    return true
  }
  static func list() {
    refs.removeAll()
    available.removeAll()
    let rows = windowList().map { row -> [String: String] in
      let ref = UUID().uuidString
      available[ref] = row
      return ["ref": ref, "name": row.1]
    }
    send(["windows": rows, "desktop": true])
  }
  static var showedCaptureSetup = false
  static func showCaptureSettings() async {
    guard !Task.isCancelled, !showedCaptureSetup, let executable = Bundle.main.executableURL else { return }
    let id = UUID().uuidString
    guard let url = URL(string:"paseo://capture-access/" + id) else { return }
    let bundle = executable.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    // Only the one-shot Settings handoff expires here. Capture follows the share lifetime.
    let deadline = Date().addingTimeInterval(60)
    prefs.set(["id":id,"pin":owner,"until":String(deadline.timeIntervalSince1970),
      "pid":String(getpid())],forKey:captureKey)
    defer {
      if prefs.dictionary(forKey:captureKey)?["id"] as? String == id { prefs.removeObject(forKey:captureKey) }
    }
    showedCaptureSetup = true
    do {
      let config = NSWorkspace.OpenConfiguration()
      config.activates = false
      _ = try await NSWorkspace.shared.open([url], withApplicationAt:bundle, configuration:config)
    } catch { showedCaptureSetup = false; return }
    while Date() < deadline && !Task.isCancelled && !CGPreflightScreenCaptureAccess() {
      do { try await Task.sleep(nanoseconds:1_000_000_000) } catch { break }
    }
  }
  static let pending = PendingWindowCapture()
  static var movie: AnyObject?
  static var ending = false
  static func finishAndExit() {
    guard !ending else { return }
    ending = true
    pending.cancel()
    if #available(macOS 15.0, *), let current = movie as? WindowMovie {
      Task { @MainActor in
        _ = try? await current.finish()
        exit(0)
      }
    } else { exit(0) }
  }
  @available(macOS 15.0, *)
  static func finishMovie() async {
    guard let current = movie as? WindowMovie else { send(["recording":"not_running"]); return }
    defer { movie = nil }
    do { send(try await current.finish()) }
    catch { await current.discard(); send(["recording":"save_failed"]) }
  }
  @available(macOS 14.0, *)
  @MainActor static func captureSelected(record: Bool = false) async {
    func permitted() -> Bool {
      !conversationOnly && hasWindow && (globalControl ? authorized() : CommandLine.arguments.count == 1)
    }
    guard permitted(), valid(), AXIsProcessTrusted(),
      snapshotTitle == string(window, kAXTitleAttribute),
      let frame = bounds(window), frame.width > 0, frame.height > 0
    else { send(["capture":"select_window"]); return }
    let selected = window
    let title = attr(selected,kAXTitleAttribute) as? String ?? ""
    var pid: pid_t = 0
    guard AXUIElementGetPid(selected, &pid) == .success else { send(["capture":"select_window"]); return }
    func unchanged() -> Bool {
      !ending && !Task.isCancelled && permitted() && AXIsProcessTrusted() && valid() && CFEqual(selected,window)
        && bounds(selected) == frame && (attr(selected,kAXTitleAttribute) as? String ?? "") == title
    }
    func execute() async -> [String:Any] {
      guard unchanged(), CGPreflightScreenCaptureAccess() else { return ["capture":"window_changed"] }
      do {
        let list = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly:true)
        guard unchanged() else { return ["capture":"window_changed","reason":"selection_changed"] }
        // Window layers filter thumbnail clutter, not the user's selected capture.
        let windows = list.windows.filter { $0.isOnScreen }
        let rows: [WindowIdentity?] = windows.map { win in
          guard let owner = win.owningApplication?.processID else { return nil }
          return WindowIdentity(pid:owner,frame:win.frame,title:win.title ?? "",number:win.windowID)
        }
        let identity = WindowIdentity(pid:pid,frame:frame,title:title,number:selectedCaptureNumber)
        let resolution = identity.resolve(in:rows)
        guard let index = resolution.index else {
          return ["capture":"window_changed_or_ambiguous","reason":resolution.reason]
        }
        let target = windows[index]
        selectedCaptureNumber = target.windowID
        let filter = SCContentFilter(desktopIndependentWindow:target)
        let config = SCStreamConfiguration()
        let scale = min(2.0, 1600 / max(frame.width,frame.height))
        config.width = max(1,Int(frame.width * scale))
        config.height = max(1,Int(frame.height * scale))
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        if record {
          guard #available(macOS 15.0, *) else { return ["recording":"requires_macos_15"] }
          let size = movieSize(filter.contentRect.size, scale:CGFloat(filter.pointPixelScale))
          guard size != .zero else { return ["recording":"invalid_content_size"] }
          config.width = Int(size.width)
          config.height = Int(size.height)
          config.scalesToFit = true
          let recording = WindowMovie()
          let folder = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Movies/Neko Agent",isDirectory:true)
          do {
            try await recording.begin(filter,config,directory:folder)
            guard unchanged(), CGPreflightScreenCaptureAccess() else {
              await recording.discard(); return ["recording":"window_changed"]
            }
            movie = recording
            return ["recording":"started","width":config.width,"height":config.height]
          } catch { await recording.discard(); return ["recording":"start_failed"] }
        }
        let image = try await SCScreenshotManager.captureImage(contentFilter:filter,configuration:config)
        guard unchanged(), CGPreflightScreenCaptureAccess() else {
          return ["capture":"window_changed"]
        }
        guard let bytes = NSBitmapImageRep(cgImage:image).representation(using:.jpeg,properties:[.compressionFactor:0.86]),
          bytes.count <= 2_000_000 else { return ["capture":"encoding_failed"] }
        return ["jpeg":bytes.base64EncodedString(),"width":image.width,"height":image.height]
      } catch { return ["capture":"unavailable"] }
    }
    if CGPreflightScreenCaptureAccess() { send(await execute()); return }
    pending.start(action:record ? "record_start" : "screenshot", valid:unchanged,
      ready:CGPreflightScreenCaptureAccess, execute:execute)
    send(pending.status())
    if globalControl { await showCaptureSettings() }
  }
  static func desktop(_ action: String, _ input: [String: String]) -> Bool {
    guard globalControl else { return false }
    if action == "windows" {
      list()
      return true
    }
    if action == "open", let id = input["bundleId"],
      let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id),
      Bundle(url: url)?.bundleIdentifier == id
    {
      refs.removeAll()
      available.removeAll()
      hasWindow = false
      let options = NSWorkspace.OpenConfiguration()
      options.activates = false
      NSWorkspace.shared.openApplication(at: url, configuration: options) {
        running, error in
        send(["opened": running != nil && error == nil, "refreshRequired": true])
      }
      return true
    }
    if action == "select", let ref = input["ref"], let selected = available[ref],
      windowList().contains(where: { CFEqual($0.0, selected.0) && $0.1 == selected.1 })
    {
      window = selected.0
      selectedCaptureNumber = nil
      hasWindow = true
      available.removeAll()
      label.title = selected.1
      // Selecting a capture target must not reorder the user’s windows.
      snapshot()
      return true
    }
    if !hasWindow || !valid() { end("창 목록을 다시 조회해 주세요.") }
    return false
  }
  static var chats = [String: (String, String, AXUIElement?)]()
  static func sidebar(duetOnly: Bool = false) -> [(AXUIElement, String, String)] {
    var stack = [(window, false)]
    var result = [(AXUIElement, String, String)]()
    for _ in 0..<1200 {
      guard let (node, inside) = stack.popLast() else { break }
      let role = string(node, kAXRoleAttribute)
      if duetOnly && inside && role == "AXLink" {
        if let address = documentURL(node, kAXURLAttribute), [duetHome,duetHome+"/"].contains(address) {
          return [(node,duetHome,"Duet")]
        }
        continue
      }
      let name = [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute]
        .map { string(node, $0) }.first { !$0.isEmpty } ?? ""
      let side = inside || role == "AXNavigation" || ["사이드바", "Sidebar"].contains(name)
      if !duetOnly && side && role == "AXLink", let url = documentURL(node, kAXURLAttribute) {
        if url == duetHome || url == duetHome + "/" { result.append((node, duetHome, name)) }
        else if let chat = claudeChatURL(url) { result.append((node, chat, name)) }
      }
      if !duetOnly && side && role == "AXButton" && ["Claude로 돌아가기", "Back to Claude"].contains(name) {
        result.append((node, "back", name))
      }
      if side || !["AXStaticText", "AXLink", "AXTextArea", "AXTextField", "AXButton"].contains(role) {
        let children = attr(node, kAXChildrenAttribute) as? [AXUIElement] ?? []
        stack.append(contentsOf: children.prefix(300).reversed().map { ($0, side) })
      }
      if !side && !result.isEmpty { break }
    }
    return result
  }
  static func navigate(_ link: AXUIElement, to address: String) {
    guard authorized(),
          AXUIElementPerformAction(link, kAXPressAction as CFString) == .success
    else { end("Claude 대화 이동 실패") }
    for _ in 0..<60 {
      Thread.sleep(forTimeInterval: 0.08)
      if let url = chatAddress(window), (address == "back" ? url != duetHome : url == address) {
        boundChat = url
        return
      }
    }
    // A slow sidebar transition must not discard an already verified personal conversation.
    if let current = chatAddress(window), current == duetHome {
      boundChat = current
      return
    }
    end("claude_address_unconfirmed: Claude 대화 주소를 확인할 수 없습니다.")
  }
  static func uniqueDuetWindow() -> AXUIElement? {
    let matches = windowList().filter { chatAddress($0.0) == duetHome }
    guard matches.count <= 1 else { end("duet_ambiguous: Multiple Duet windows are open.") }
    return matches.first?.0
  }
  static func indexDuet() {
    refs.removeAll()
    draft = nil
    // Discovery must never switch a running Claude window or follow a sidebar link.
    guard let target = uniqueDuetWindow(), chatAddress(target) == duetHome else {
      chats = chats.filter { $0.value.0 != duetHome }
      send(["chats":[]]); return
    }
    window = target
    boundChat = duetHome
    let ref = chats.first(where: { $0.value.0 == duetHome })?.key ?? UUID().uuidString
    chats[ref] = (duetHome,"Duet",nil)
    let hidden = minimized(window)
    let background = hidden && !hasDuetDialog(window) &&
      collect().filter { $0.role == "AXTextArea" }.count == 1
    send(["minimized":hidden,"backgroundInput":background,"chats":[["ref":ref,"address":duetHome,"title":"Duet"]]])
  }
  static func indexClaude(allowNavigation: Bool = false) {
    refs.removeAll()
    draft = nil
    guard let current = chatAddress(window) else { end("Claude 창을 확인해 주세요.") }
    boundChat = current
    var links = sidebar()
    let returning = allowNavigation && current == duetHome && !chats.values.contains(where: { $0.0 != duetHome })
      && !minimized(window) && NSWorkspace.shared.frontmostApplication?.bundleIdentifier != "com.anthropic.claudefordesktop"
    if returning, let back = links.first(where: { $0.1 == "back" }) {
      navigate(back.0, to: "back")
      for _ in 0..<(boundChat == duetHome ? 0 : 12) {
        links = sidebar()
        if links.contains(where: { $0.1.contains("/chat/") }) { break }
        Thread.sleep(forTimeInterval: 0.1)
      }
    }
    if current != duetHome || chats.isEmpty || returning {
      chats.removeAll()
      for (node, url, name) in links where url != "back" {
        if !chats.values.contains(where: { $0.0 == url }) { chats[UUID().uuidString] = (url, name, node) }
      }
    }
    if returning, boundChat != duetHome, let duet = links.first(where: { $0.1 == duetHome }) {
      navigate(duet.0, to: duetHome)
    }
    if boundChat == current && (current == duetHome || current.range(of: "^https://claude[.]ai/chat/[a-fA-F0-9-]{36}$", options: .regularExpression) != nil),
       !chats.values.contains(where: { $0.0 == current }) {
      chats[UUID().uuidString] = (current, string(window,kAXTitleAttribute), nil)
    }
    send(["minimized":minimized(window),"chats": chats.map { ["ref": $0.key, "address": $0.value.0, "title": $0.value.1] }])
  }
  static func chooseClaude(_ ref: String) {
    guard let (address, _, _) = chats[ref] else { end("Claude 목록을 새로 고쳐 주세요.") }
    refs.removeAll()
    draft = nil
    if directDuet && address != duetHome { end("Duet conversation changed") }
    if address == duetHome {
      guard let target = uniqueDuetWindow(), CFEqual(target, window), chatAddress(window) == duetHome
        else { end("Duet is not open in the selected window. No navigation performed.") }
    }
    if chatAddress(window) != address {
      if minimized(window) { end("Open the requested chat before minimizing Claude.") }
      guard address != duetHome else { end("Duet window changed.") }
      if chatAddress(window) == duetHome, let back = sidebar().first(where: { $0.1 == "back" }) {
        navigate(back.0, to: "back")
      }
      for _ in 0..<12 {
        if let link = sidebar(duetOnly:address == duetHome).first(where: { $0.1 == address }) {
          navigate(link.0, to: address)
          break
        }
        Thread.sleep(forTimeInterval: 0.1)
      }
    }
    boundChat = address
    guard valid() else { end("선택한 Claude 대화를 다시 확인해 주세요.") }
    snapshotTitle = string(window, kAXTitleAttribute)
    send(["address": address])
  }
  static func handle(_ line: String) {
    if ending { return }
    guard let input = try? JSONDecoder().decode([String: String].self, from: Data(line.utf8)),
      let action = input["action"]
    else { end("Invalid request") }
    if (globalControl || claudeApp || directDot) && !authorized() { end("Mac 제어 허용이 해제되었습니다.") }
    if (claudeApp || directDot) && action == "stop" {
      prefs.set(true, forKey: pausedKey)
      send(["stopped": true])
      exit(0)
    }
    if directDot && prefs.bool(forKey: pausedKey) { end("Dot paused.") }
    if claudeApp && prefs.bool(forKey: pausedKey) { end("Claude 연결이 중지되었습니다.") }
    if claudeApp && action == "duet" { indexDuet(); return }
    if directDuet && action == "windows" { end("Claude sidebar requires a separate connection.") }
    if claudeApp && action == "windows" { indexClaude(allowNavigation: input["catalog"] == "explicit"); return }
    if claudeApp && action == "select" { chooseClaude(input["ref"] ?? ""); return }
    if action == "capture_status" && !conversationOnly { send(pending.status()); return }
    if action == "record_stop" && !conversationOnly {
      if pending.action == "record_start" {
        let waiting = pending.running
        pending.cancel()
        if waiting { send(["recording":"cancelled"]); return }
      }
      if #available(macOS 15.0, *) { Task { @MainActor in await finishMovie() } }
      else { send(["recording":"requires_macos_15"]) }
      return
    }
    if let actionInFlight = pending.action {
      if action == actionInFlight { send(pending.status()); return }
      if ["record_start","screenshot","select","open","windows"].contains(action) {
        send(["capture":"request_pending","action":actionInFlight]); return
      }
    }
    if movie != nil && ["select","windows","open","record_start"].contains(action) {
      send(["recording":"already_running"]); return
    }
    if action == "screenshot" || action == "record_start" {
      guard !conversationOnly else { send(["capture":"not_shared"]); return }
      if #available(macOS 14.0, *) { Task { @MainActor in await captureSelected(record:action == "record_start") } }
      else { send(["capture":"requires_macos_14"]) }
      return
    }
    if desktop(action, input) { return }
    if action == "snapshot" {
      snapshot()
      return
    }
    if conversationOnly && !canOperateChat() { end("Conversation unavailable without changing window state.") }
    guard snapshotTitle == string(window, kAXTitleAttribute) else {
      refs.removeAll()
      send(["changed": true, "refreshRequired": true])
      return
    }
    guard let ref = input["ref"], let item = refs[ref],
      collect().contains(where: {
        CFEqual($0.node, item.node) && $0.rect == item.rect && $0.text == item.text
          && $0.role == item.role
      })
    else { end("대상이 변경되었습니다.") }
    if conversationOnly {
      if action == "press" {
        guard let (field, expected) = draft, draftMinimized == snapshotMinimized,
          draftEquals(attr(field, kAXValueAttribute) as? String,expected),
          boundChat != duetHome || duetEditor(field),
          dotAddress(boundChat) == nil || dotEditor(field),
          let parent = attr(field, kAXWindowAttribute), CFEqual(parent, window)
        else { end("작성된 메시지가 달라졌습니다.") }
      }
      if action == "press"
        && !(item.role == "AXButton"
          && ["Send", "Send message", "Send Message", "메시지 보내기", "보내기"].contains(item.text))
      {
        end("대화 전송 버튼만 허용됩니다.")
      }
      if action == "fill" && (item.role != "AXTextArea" || (boundChat == duetHome && !duetEditor(item.node))) { end("대화 입력란을 확인할 수 없습니다.") }
    }
    if !conversationOnly && (action == "press" || action == "fill") && deferBackgroundChromeInput(ref,press:action == "press" ? item:nil) { return }
    if action == "point" {
      guard !item.rect.isEmpty else { end("No visible coordinates") }
      let r = item.rect
      ring.setFrame(
        NSRect(
          x: r.minX, y: (NSScreen.screens.first?.frame.height ?? 0) - r.maxY, width: r.width,
          height: r.height
        ).insetBy(dx: -4, dy: -4), display: true)
      ring.orderFrontRegardless()
      hide?.invalidate()
      hide = Timer.scheduledTimer(withTimeInterval: 3, repeats: false) { _ in
        DispatchQueue.main.async { ring.orderOut(nil) }
      }
      send(["pointed": ref])
    } else if action == "fill", valid(), (!conversationOnly || canOperateChat()), string(window, kAXTitleAttribute) == snapshotTitle,
      item.role == "AXTextField" || item.role == "AXTextArea",
      let text = input["text"], !text.isEmpty, text.utf16.count <= 4000, emptyEditor(item.node)
    {
      refs.removeAll()
      let written = AXUIElementSetAttributeValue(
        item.node, kAXValueAttribute as CFString, text as CFString)
      // Electron may acknowledge AXValue before the editor reflects it, or time
      // out after accepting the edit. Read back only. Never retry the write.
      var verified = written == .success && draftEquals(attr(item.node, kAXValueAttribute) as? String,text)
      if conversationOnly && !verified && (written == .success || written == .cannotComplete) {
        let deadline = ProcessInfo.processInfo.systemUptime + (personal ? 5.5 : 2.5)
        while ProcessInfo.processInfo.systemUptime < deadline {
          RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.1))
          guard canOperateChat() else { break }
          let observed = attr(item.node, kAXValueAttribute) as? String
          if draftEquals(observed,text) {
            verified = valid()
            break
          }
          if let observed, !isBlank(observed,item.node) { break }
        }
      }
      if conversationOnly && verified { draft = (item.node, text); draftMinimized = snapshotMinimized }
      send(["filled": verified, "refreshRequired": true])
    } else if action == "press", pressable(item), valid(), (!conversationOnly || canOperateChat()),
      string(window, kAXTitleAttribute) == snapshotTitle
    {
      if !conversationOnly && handleChromePress(item,ref) { return }
      guard AXUIElementPerformAction(item.node,kAXPressAction as CFString) == .success else {
        refs.removeAll()
        send(["unconfirmed":true,"refreshRequired":true,"retryAutomatically":false]); return
      }
      refs.removeAll()
      let pendingDraft = draft
      draft = nil
      if personal, let (field, expected) = pendingDraft {
        // Electron can acknowledge an AX action without consuming the draft.
        // Observe only; never repeat a press or bring the window forward.
        let deadline = ProcessInfo.processInfo.systemUptime + 5.5
        while ProcessInfo.processInfo.systemUptime < deadline {
          guard canOperateChat(), let value = attr(field,kAXValueAttribute) as? String else { break }
          if isBlank(value,field) {
            send(["pressed":ref,"refreshRequired":true]); return
          }
          if !draftEquals(value,expected) { break }
          RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.1))
        }
        send(["unconfirmed":true,"refreshRequired":true]); return
      }
      send(["pressed": ref, "refreshRequired": true])
    } else {
      end("허용되지 않거나 사용할 수 없는 동작입니다.")
    }
  }
}
Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
  DispatchQueue.main.async {
    // Checking the entire Electron tree on every idle tick can consume most of
    // a core. collect, fill and press each revalidate the bound conversation.
    if directDot {
      if prefs.bool(forKey: pausedKey) || !authorized() || !AXIsProcessTrusted() || attr(window,kAXRoleAttribute) == nil {exit(0)}
      return
    }
    if claudeApp && (prefs.bool(forKey: pausedKey) || attr(window, kAXRoleAttribute) == nil) { exit(0) }
    if (globalControl || claudeApp) ? !authorized() : !valid() { Controls.finishAndExit() }
  }
}
if !conversationOnly {
  DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(shareMinutes * 60)) { Controls.finishAndExit() }
}
DispatchQueue.main.async { if directDuet { Controls.indexDuet() } else if claudeApp { Controls.indexClaude(allowNavigation: !resumeClaude) } else if globalControl { Controls.list() } else { Controls.snapshot() } }
DispatchQueue.global().async {
  while let line = readLine() { DispatchQueue.main.sync { Controls.handle(line) } }
  DispatchQueue.main.async { Controls.finishAndExit() }
}
app.run()

// MARK: - Deferred capture
@MainActor final class PendingWindowCapture {
  private(set) var action: String?
  private var task: Task<Void,Never>?
  private var result: [String:Any]?
  var running: Bool { task != nil }

  func cancel() {
    task?.cancel()
    task = nil
    action = nil
    result = nil
  }

  func status() -> [String:Any] {
    if let result { cancel(); return result }
    guard let action else { return ["capture":"idle"] }
    return ["capture":"waiting_for_permission","action":action,"appName":productName,
      "settings":"paseo://settings/mac-control","sharingActive":true]
  }

  // Return the acknowledgement immediately. Only status may deliver the deferred
  // response so it can never satisfy an unrelated command on the same pipe.
  func start(action:String, valid:@escaping () -> Bool, ready:@escaping () -> Bool,
             sleep:@escaping () async throws -> Void = { try await Task.sleep(nanoseconds:1_000_000_000) },
             execute:@escaping () async -> [String:Any]) {
    guard self.action == nil else { return }
    self.action = action
    task = Task { @MainActor in
      while !Task.isCancelled {
        guard valid() else { result = ["capture":"window_changed"]; task = nil; return }
        if ready() {
          let value = await execute()
          guard !Task.isCancelled else { return }
          result = value
          task = nil
          return
        }
        do { try await sleep() } catch { return }
      }
    }
  }
}

// MARK: - Single-window movie
@available(macOS 15.0, *)
final class WindowMovie: NSObject, SCRecordingOutputDelegate {
  private var stream: SCStream?
  private var output: SCRecordingOutput?
  private var file: URL?
  private var started = false
  private var finished = false
  private var failed = false

  func recordingOutputDidStartRecording(_ recordingOutput: SCRecordingOutput) {
    DispatchQueue.main.async { self.started = true }
  }
  func recordingOutputDidFinishRecording(_ recordingOutput: SCRecordingOutput) {
    DispatchQueue.main.async { self.finished = true }
  }
  func recordingOutput(_ recordingOutput: SCRecordingOutput, didFailWithError error: Error) {
    DispatchQueue.main.async { self.failed = true }
  }

  @MainActor func begin(_ filter: SCContentFilter, _ config: SCStreamConfiguration,
                        directory: URL) async throws {
    let fm = FileManager.default
    let folder = directory.appendingPathComponent("Neko-" + UUID().uuidString, isDirectory:true)
    try fm.createDirectory(at:folder, withIntermediateDirectories:true, attributes:[.posixPermissions:0o700])
    let url = folder.appendingPathComponent("Window.mp4")
    file = url
    let options = SCRecordingOutputConfiguration()
    options.outputURL = url
    options.outputFileType = .mp4
    options.videoCodecType = .h264
    config.width = max(2,config.width / 2 * 2)
    config.height = max(2,config.height / 2 * 2)
    config.minimumFrameInterval = CMTime(value:1,timescale:30)
    config.capturesAudio = false
    config.captureMicrophone = false
    config.showsCursor = true
    let recorder = SCRecordingOutput(configuration:options,delegate:self)
    let session = SCStream(filter:filter,configuration:config,delegate:nil)
    try session.addRecordingOutput(recorder)
    stream = session
    output = recorder
    try await session.startCapture()
    for _ in 0..<100 where !started && !failed {
      try await Task.sleep(nanoseconds:50_000_000)
    }
    guard started && !failed && !finished else { throw CocoaError(.fileWriteUnknown) }
  }

  @MainActor func finish() async throws -> [String:Any] {
    guard let session = stream, let url = file else { throw CocoaError(.fileNoSuchFile) }
    if !finished && !failed { try await session.stopCapture() }
    for _ in 0..<200 where !finished && !failed {
      try await Task.sleep(nanoseconds:50_000_000)
    }
    guard finished && !failed else { throw CocoaError(.fileWriteUnknown) }
    let asset = AVURLAsset(url:url)
    let duration = try await asset.load(.duration).seconds
    guard duration.isFinite, duration > 0, try await !asset.loadTracks(withMediaType:.video).isEmpty,
      let size = try url.resourceValues(forKeys:[.fileSizeKey]).fileSize, size > 0
      else { throw CocoaError(.fileReadCorruptFile) }
    output = nil
    stream = nil
    return ["recording":"saved","path":url.path,"bytes":size,"seconds":duration]
  }

  @MainActor func discard() async {
    if !finished && !failed { try? await stream?.stopCapture() }
    if let url = file {
      try? FileManager.default.removeItem(at:url)
      try? FileManager.default.removeItem(at:url.deletingLastPathComponent())
    }
    stream = nil
    output = nil
  }
}
// MARK: - End movie
