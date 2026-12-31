import AppKit
import ScreenCaptureKit
import ApplicationServices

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
  else { end("Launch Mac control from the installed Neko Agent daemon.") }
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
let prefs = UserDefaults(suiteName: "sh.paseo.local.desktop-control")!
let owner = (globalControl || claudeApp || directDot) ? CommandLine.arguments[2] : ""
let dotPausedKey = "NekoDotPaused.v1"
let pausedKey = directDot ? dotPausedKey : "NekoClaudePaused.v1"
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
    if !prefs.bool(forKey: screenAskedKey) {
      prefs.set(true,forKey:screenAskedKey)
      if CGRequestScreenCaptureAccess() { send(["openScreenSettings":false]); exit(0) }
    }
    send(["openScreenSettings":current() && !CGPreflightScreenCaptureAccess()])
    exit(0)
  }
  if action == "duet" || action == "open-dot" || action == "open-duet" {
    let dot = action == "open-dot"
    let id = dot ? "com.openai.codex" : "com.anthropic.claudefordesktop"
    func probe() -> String {
      if prefs.bool(forKey:dot ? dotPausedKey : pausedKey) { return "paused" }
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
    for key in [pausedKey, dotPausedKey] { prefs.set(true, forKey: key) }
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
  guard trusted else { end("mac_access_required: Enable Accessibility for Neko Agent.") }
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
    end("Open Neko Agent settings to finish Mac control setup")
  }
}
func windowList() -> [(AXUIElement, String)] {
  var result: [(AXUIElement, String)] = []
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
    for win in attr(target, kAXWindowsAttribute) as? [AXUIElement] ?? [] {
      let title = string(win, kAXTitleAttribute)
      if !conversationOnly && attr(win, kAXMinimizedAttribute) as? Bool == true { continue }
      result.append((win, "\(program.localizedName ?? "") — \(title)"))
    }
  }
  return result
}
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
    if !resumeClaude { prefs.removeObject(forKey: pausedKey) }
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
  dialog.messageText = "Neko Agent · 창 한 개 공유"
  dialog.informativeText = "선택한 창의 표시 문구가 모델에 전달됩니다. 최대 5분 동안 공유합니다."
  dialog.addButton(withTitle: "취소")
  dialog.addButton(withTitle: "보기와 위치 안내")
  dialog.addButton(withTitle: "버튼 제어와 빈 입력란 작성 허용")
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
    dialog.messageText = "Neko Agent · 대화 한 개 연결"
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
var boundChat = conversationOnly ? chatAddress(window) : nil
if directDuet && boundChat != duetHome { end("Duet conversation changed") }
if directDot && boundChat != attachedDot { end("Dot conversation changed") }
if conversationOnly && boundChat == nil { end("대화가 변경되었습니다.") }
var snapshotTitle = string(window, kAXTitleAttribute)
let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
let menu = NSMenu()
let connectionTitle = "Neko Agent"
statusItem.button?.image = NSImage(systemSymbolName: conversationOnly ? "bubble.left.and.bubble.right" : "display", accessibilityDescription: connectionTitle)
if statusItem.button?.image == nil { statusItem.button?.title = "N" }
statusItem.button?.toolTip = connectionTitle
menu.addItem(withTitle: connectionTitle, action: nil, keyEquivalent: "")
let label = menu.addItem(withTitle: windowName, action: nil, keyEquivalent: "")
menu.addItem(.separator())
let stop = menu.addItem(withTitle: stopTitle, action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
stop.target = app
final class Revoke: NSObject {
  @MainActor @objc func pause() {
    if authorized() { prefs.set(true, forKey: pausedKey) }
    NSApplication.shared.terminate(nil)
  }
  @MainActor @objc func settings() {
    if let url = URL(string: "paseo://settings/mac-control") { NSWorkspace.shared.open(url) }
  }
}
let revoker = Revoke()
if claudeApp || directDot {
  stop.target = revoker
  stop.action = #selector(Revoke.pause)
}
if globalControl || claudeApp {
  let configure = menu.addItem(withTitle: "Neko Agent…", action: #selector(Revoke.settings), keyEquivalent: "")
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
    send([
      "title": snapshotTitle, "controls": list, "controlAllowed": canPress && (!conversationOnly || canOperateChat()) && (!snapshotMinimized || background),
      "minimized":snapshotMinimized,"backgroundInput":background,
      "address": boundChat ?? "",
    ])
  }
  static var draft: (AXUIElement, String)?
  static var available = [String: (AXUIElement, String)]()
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
  @MainActor static func waitForScreenAccess(_ unchanged: () -> Bool) async -> Bool {
    if CGPreflightScreenCaptureAccess() { return true }
    guard !showedCaptureSetup, let executable = Bundle.main.executableURL else { return false }
    let id = UUID().uuidString
    guard let url = URL(string:"paseo://capture-access/" + id) else { return false }
    let bundle = executable.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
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
    } catch { showedCaptureSetup = false; return false }
    while Date() < deadline && !Task.isCancelled && unchanged() {
      if CGPreflightScreenCaptureAccess() { showedCaptureSetup = false; return true }
      do { try await Task.sleep(nanoseconds:500_000_000) } catch { break }
    }
    return false
  }
  // AX references and ScreenCaptureKit IDs are different. Never guess by title alone.
  @available(macOS 14.0, *)
  @MainActor static func captureSelected() async {
    guard globalControl, authorized(), hasWindow, valid(), AXIsProcessTrusted(),
      snapshotTitle == string(window, kAXTitleAttribute),
      let frame = bounds(window), frame.width > 0, frame.height > 0,
      let title = attr(window, kAXTitleAttribute) as? String, !title.isEmpty
    else { send(["capture":"select_window"]); return }
    let selected = window
    var pid: pid_t = 0
    guard AXUIElementGetPid(selected, &pid) == .success else { send(["capture":"select_window"]); return }
    func unchanged() -> Bool {
      authorized() && AXIsProcessTrusted() && hasWindow && valid() && CFEqual(selected,window)
        && bounds(selected) == frame && attr(selected,kAXTitleAttribute) as? String == title
    }
    let granted = await waitForScreenAccess(unchanged)
    guard unchanged() else { send(["capture":"window_changed"]); return }
    guard granted else {
      send(["capture":"permission_required","settings":"paseo://settings/mac-control"])
      return
    }
    do {
      let list = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly:true)
      let matches = list.windows.filter { candidate in
        candidate.owningApplication?.processID == pid && candidate.title == title &&
          candidate.frame.integral == frame.integral && candidate.isOnScreen
      }
      guard unchanged(), matches.count == 1, let target = matches.first else {
        send(["capture":"window_changed_or_ambiguous"]); return
      }
      let filter = SCContentFilter(desktopIndependentWindow:target)
      let config = SCStreamConfiguration()
      let scale = min(2.0, 1600 / max(frame.width,frame.height))
      config.width = max(1,Int(frame.width * scale))
      config.height = max(1,Int(frame.height * scale))
      config.showsCursor = false
      config.ignoreShadowsSingleWindow = true
      let image = try await SCScreenshotManager.captureImage(contentFilter:filter,configuration:config)
      guard unchanged(), CGPreflightScreenCaptureAccess() else {
        send(["capture":"window_changed"]); return
      }
      guard let bytes = NSBitmapImageRep(cgImage:image).representation(using:.jpeg,properties:[.compressionFactor:0.86]),
        bytes.count <= 2_000_000 else { send(["capture":"encoding_failed"]); return }
      send(["jpeg":bytes.base64EncodedString(),"width":image.width,"height":image.height])
    } catch { send(["capture":"unavailable"]) }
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
      NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration()) {
        running, error in
        send(["opened": running != nil && error == nil, "refreshRequired": true])
      }
      return true
    }
    if action == "select", let ref = input["ref"], let selected = available[ref],
      windowList().contains(where: { CFEqual($0.0, selected.0) && $0.1 == selected.1 })
    {
      window = selected.0
      hasWindow = true
      available.removeAll()
      label.title = selected.1
      _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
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
    if action == "screenshot" {
      guard globalControl else { send(["capture":"desktop_required"]); return }
      if #available(macOS 14.0, *) { Task { @MainActor in await captureSelected() } }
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
      string(window, kAXTitleAttribute) == snapshotTitle,
      AXUIElementPerformAction(item.node, kAXPressAction as CFString) == .success
    {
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
    if (globalControl || claudeApp) ? !authorized() : !valid() { exit(0) }
  }
}
if !conversationOnly {
  DispatchQueue.global().asyncAfter(deadline: .now() + 300) { exit(0) }
}
DispatchQueue.main.async { if directDuet { Controls.indexDuet() } else if claudeApp { Controls.indexClaude(allowNavigation: !resumeClaude) } else if globalControl { Controls.list() } else { Controls.snapshot() } }
DispatchQueue.global().async {
  while let line = readLine() { DispatchQueue.main.sync { Controls.handle(line) } }
  exit(0)
}
app.run()
