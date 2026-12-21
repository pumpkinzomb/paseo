import AppKit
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
let conversationOnly = CommandLine.arguments.dropFirst().first == "--conversation"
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
func chatAddress(_ win: AXUIElement) -> String? {
  var pid: pid_t = 0
  guard AXUIElementGetPid(win, &pid) == .success,
    let program = NSRunningApplication(processIdentifier: pid),
    let bundle = program.bundleIdentifier,
    ["com.anthropic.claudefordesktop", "com.openai.codex"].contains(bundle),
    let document = webDocument(win),
    let url = URL(string: document), url.scheme == "https", url.user == nil, url.password == nil,
    url.port == nil, url.fragment == nil, url.query == nil
  else { return nil }
  if bundle == "com.anthropic.claudefordesktop" && url.host == "claude.ai" {
    if document == duetHome + "/" { return duetHome }
    return document
  }
  if bundle == "com.openai.codex" && url.host == "chatgpt.com" { return document }
  return nil
}
func duetEditor(_ node: AXUIElement) -> Bool {
  let hints = [kAXDescriptionAttribute, kAXTitleAttribute, kAXPlaceholderValueAttribute]
  return hints.contains { key in
    let label = string(node,key).lowercased()
    return label.contains("claude duet") && (label.contains("메시지") || label.contains("message"))
  }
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
if globalControl {
  guard let executable = Bundle.main.executableURL?.resolvingSymlinksInPath(),
    let parent = parentExecutable(),
    executable.deletingLastPathComponent().lastPathComponent == "Helpers",
    parent.path.hasPrefix(
      executable.deletingLastPathComponent().deletingLastPathComponent().path + "/")
  else { end("Launch Mac control from the installed Neko Agent daemon.") }
}
let permissionKey = "NekoDesktopControl.v1"
let prefs = UserDefaults(suiteName: "sh.paseo.local.desktop-control")!
let owner = globalControl ? CommandLine.arguments[2] : ""
let trusted = AXIsProcessTrusted()
if CommandLine.arguments.contains("--status") {
  send([
    "accessibility": trusted,
    "desktopEnabled": globalControl && prefs.string(forKey: permissionKey) == owner,
  ])
  exit(0)
}
guard trusted else {
  if globalControl || conversationOnly {
    _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
  }
  end("시스템 설정에서 Neko Agent 화면 도우미의 손쉬운 사용 권한을 확인해 주세요.")
}
func windowList() -> [(AXUIElement, String)] {
  var result: [(AXUIElement, String)] = []
  for program in NSWorkspace.shared.runningApplications
  where program.activationPolicy == .regular
    && program.processIdentifier != ProcessInfo.processInfo.processIdentifier
  {
    let target = AXUIElementCreateApplication(program.processIdentifier)
    AXUIElementSetMessagingTimeout(target, 0.2)
    if conversationOnly {
      guard ["com.anthropic.claudefordesktop","com.openai.codex"].contains(program.bundleIdentifier ?? "") else {continue}
      if program.bundleIdentifier == "com.anthropic.claudefordesktop" {
        _ = AXUIElementSetAttributeValue(target, "AXManualAccessibility" as CFString, kCFBooleanTrue)
      }
    }
    for win in attr(target, kAXWindowsAttribute) as? [AXUIElement] ?? [] {
      let title = string(win, kAXTitleAttribute)
      if attr(win, kAXMinimizedAttribute) as? Bool == true { continue }
      result.append((win, "\(program.localizedName ?? "") — \(title)"))
    }
  }
  return result
}
let canPress: Bool
var window: AXUIElement
var windowName = ""
var hasWindow = false
if globalControl {
  guard owner.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else {
    end("Missing coordinator")
  }
  if prefs.string(forKey: permissionKey) != owner {
    let prompt = NSAlert()
    prompt.messageText = "Neko Agent · 코디네이터의 Mac 전체 제어"
    prompt.informativeText =
      "이 Mac에서 코디네이터가 앱을 열고 창 목록과 화면 문구를 모델에 보내며, 입력과 버튼 조작으로 메시지를 전송하거나 파일을 수정할 수 있습니다. 앱을 다시 열어도 허용이 유지됩니다. 제어 표시줄에서 언제든 권한을 해제할 수 있습니다."
    prompt.addButton(withTitle: "취소")
    prompt.addButton(withTitle: "이 코디네이터에 허용")
    app.activate(ignoringOtherApps: true)
    guard prompt.runModal() == .alertSecondButtonReturn else { end("Mac 제어 취소") }
    prefs.set(owner, forKey: permissionKey)
  }
  canPress = true
  window = AXUIElementCreateSystemWide()
  windowName = "Mac 전체 · 창 선택 대기"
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
      case "dot": return doc.hasPrefix("https://chatgpt.com/dots/") && !doc.hasPrefix("https://chatgpt.com/dots/home")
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
    NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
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
      "선택한 대화에서만 화면 문구를 읽고, 입력을 허용하면 메시지도 보낼 수 있습니다. 대화가 바뀌거나 30분이 지나면 연결이 종료됩니다."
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
let boundChat = conversationOnly ? chatAddress(window) : nil
if conversationOnly && boundChat == nil { end("대화가 변경되었습니다.") }
var snapshotTitle = string(window, kAXTitleAttribute)
let bar = NSPanel(
  contentRect: NSRect(x: 0, y: 0, width: 480, height: 44),
  styleMask: [.nonactivatingPanel, .titled], backing: .buffered, defer: false)
bar.title =
  globalControl
  ? "Neko Agent · Mac 전체 제어 중" : (canPress ? "Neko Agent · 창 제어 중" : "Neko Agent · 보기 전용")
bar.level = .floating
bar.isFloatingPanel = true
bar.hidesOnDeactivate = false
bar.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
let label = NSTextField(labelWithString: windowName)
label.frame = NSRect(x: 10, y: 11, width: 280, height: 22)
bar.contentView?.addSubview(label)
let stop = NSButton(title: "중지", target: app, action: #selector(NSApplication.terminate(_:)))
stop.frame = NSRect(x: 295, y: 7, width: 72, height: 30)
bar.contentView?.addSubview(stop)
final class Revoke: NSObject {
  @MainActor @objc func revoke() {
    prefs.removeObject(forKey: permissionKey)
    NSApplication.shared.terminate(nil)
  }
}
let revoker = Revoke()
if globalControl {
  let revoke = NSButton(title: "허용 해제", target: revoker, action: #selector(Revoke.revoke))
  revoke.frame = NSRect(x: 370, y: 7, width: 100, height: 30)
  bar.contentView?.addSubview(revoke)
}
bar.center()
bar.orderFrontRegardless()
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
func valid() -> Bool {
  (!conversationOnly || chatAddress(window) == boundChat)
    && attr(window, kAXRoleAttribute) as? String == kAXWindowRole
    && attr(window, kAXMinimizedAttribute) as? Bool != true
    && ((attr(window, "AXSheets") as? [AXUIElement]) ?? []).isEmpty
}
struct Item {
  let node: AXUIElement
  let role: String
  let text: String
  let rect: CGRect
}
var refs = [String: Item]()
@MainActor enum Controls {
  static func emptyEditor(_ node: AXUIElement) -> Bool {
    guard canPress, string(node, kAXSubroleAttribute) != "AXSecureTextField",
      attr(node, kAXEnabledAttribute) as? Bool == true,
      let value = attr(node, kAXValueAttribute) as? String, value.isEmpty
    else { return false }
    var writable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(node, kAXValueAttribute as CFString, &writable)
      == .success && writable.boolValue
  }
  static func collect() -> [Item] {
    guard valid(), let frame = bounds(window) else { end("대상 창이 변경되었습니다. 다시 선택해 주세요.") }
    var items = [Item]()
    let personalDuet = boundChat == duetHome
    var pending = [window]
    let deadline = ProcessInfo.processInfo.systemUptime + 1.5
    for _ in 0..<600 {
      guard let node = pending.popLast(), items.count < (conversationOnly ? 200 : 100),
        ProcessInfo.processInfo.systemUptime < deadline
      else { break }
      let role = string(node, kAXRoleAttribute)
      if role == "AXTextField" || role == "AXTextArea"
        || string(node, kAXSubroleAttribute) == "AXSecureTextField"
      {
        if role == "AXTextField" || role == "AXTextArea", !personalDuet || duetEditor(node), emptyEditor(node),
          let rect = bounds(node), !rect.isEmpty, frame.contains(rect)
        {
          let hint = string(node, kAXPlaceholderValueAttribute)
          items.append(
            Item(node: node, role: personalDuet ? "AXTextArea" : role, text: hint.isEmpty ? "빈 입력란" : hint, rect: rect))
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
      if !text.isEmpty, let rect = bounds(node), !rect.isEmpty, frame.contains(rect),
        !CFEqual(node, window)
      {
        items.append(Item(node: node, role: role, text: text, rect: rect))
      }
    }
    if personalDuet {items.reverse()}
    return items
  }
  static func pressable(_ item: Item) -> Bool {
    canPress
      && [
        "AXButton", "AXCheckBox", "AXRadioButton", "AXLink", "AXMenuButton", "AXPopUpButton",
        "AXRow",
      ].contains(item.role)
      && attr(item.node, kAXEnabledAttribute) as? Bool == true
  }
  static func snapshot() {
    refs.removeAll()
    snapshotTitle = string(window, kAXTitleAttribute)
    let list: [[String: Any]] = collect().map { item in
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
    send([
      "title": snapshotTitle, "controls": list, "controlAllowed": canPress,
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
      label.stringValue = selected.1
      _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
      snapshot()
      return true
    }
    if !hasWindow || !valid() { end("창 목록을 다시 조회해 주세요.") }
    return false
  }
  static func handle(_ line: String) {
    guard let input = try? JSONDecoder().decode([String: String].self, from: Data(line.utf8)),
      let action = input["action"]
    else { end("Invalid request") }
    if globalControl && prefs.string(forKey: permissionKey) != owner { end("Mac 제어 허용이 해제되었습니다.") }
    if desktop(action, input) { return }
    if action == "snapshot" {
      snapshot()
      return
    }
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
        guard let (field, expected) = draft,
          (attr(field, kAXValueAttribute) as? String) == expected,
          boundChat != duetHome || duetEditor(field),
          let parent = attr(field, kAXWindowAttribute), CFEqual(parent, window)
        else { end("작성된 메시지가 달라졌습니다.") }
        draft = nil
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
    } else if action == "fill", valid(), string(window, kAXTitleAttribute) == snapshotTitle,
      item.role == "AXTextField" || item.role == "AXTextArea",
      let text = input["text"], !text.isEmpty, text.utf16.count <= 4000, emptyEditor(item.node)
    {
      refs.removeAll()
      let written = AXUIElementSetAttributeValue(
        item.node, kAXValueAttribute as CFString, text as CFString)
      let verified = written == .success && (attr(item.node, kAXValueAttribute) as? String) == text
      if conversationOnly && verified { draft = (item.node, text) }
      send(["filled": verified, "refreshRequired": true])
    } else if action == "press", pressable(item), valid(),
      string(window, kAXTitleAttribute) == snapshotTitle,
      AXUIElementPerformAction(item.node, kAXPressAction as CFString) == .success
    {
      refs.removeAll()
      send(["pressed": ref, "refreshRequired": true])
    } else {
      end("허용되지 않거나 사용할 수 없는 동작입니다.")
    }
  }
}
Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
  DispatchQueue.main.async {
    if globalControl ? prefs.string(forKey: permissionKey) != owner : !valid() { exit(0) }
  }
}
DispatchQueue.global().asyncAfter(deadline: .now() + (conversationOnly ? 1800 : 300)) { exit(0) }
DispatchQueue.main.async { if globalControl { Controls.list() } else { Controls.snapshot() } }
DispatchQueue.global().async {
  while let line = readLine() { DispatchQueue.main.sync { Controls.handle(line) } }
  exit(0)
}
app.run()
