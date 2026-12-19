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
guard AXIsProcessTrusted() else { end("시스템 설정에서 Neko Agent 화면 도우미의 손쉬운 사용 권한을 확인해 주세요.") }
let dialog = NSAlert()
dialog.messageText = "Neko Agent · 창 한 개 공유"
dialog.informativeText = "선택한 창의 표시 문구와 버튼 정보가 이 대화의 모델에 전달됩니다. 최대 5분 동안 공유하며 언제든 중지할 수 있습니다."
dialog.addButton(withTitle: "취소")
dialog.addButton(withTitle: "보기와 위치 안내")
dialog.addButton(withTitle: "버튼 누르기도 허용")
let picker = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 340, height: 26))
picker.addItem(withTitle: "창을 선택하세요")
var windows: [AXUIElement] = []
for program in NSWorkspace.shared.runningApplications where program.activationPolicy == .regular {
  let target = AXUIElementCreateApplication(program.processIdentifier)
  AXUIElementSetMessagingTimeout(target, 0.25)
  for window in attr(target, kAXWindowsAttribute) as? [AXUIElement] ?? [] {
    let title = string(window, kAXTitleAttribute)
    if title.isEmpty || attr(window, kAXMinimizedAttribute) as? Bool == true { continue }
    windows.append(window)
    picker.addItem(withTitle: "\(windows.count). \(program.localizedName ?? "") — \(title)")
  }
}
dialog.accessoryView = picker
app.activate(ignoringOtherApps: true)
let answer = dialog.runModal()
let offset = picker.indexOfSelectedItem - 1
guard windows.indices.contains(offset),
  answer == .alertSecondButtonReturn || answer == .alertThirdButtonReturn
else { end("창 공유 취소") }
let canPress = answer == .alertThirdButtonReturn
let window = windows[offset]
let initialTitle = string(window, kAXTitleAttribute)
let bar = NSPanel(
  contentRect: NSRect(x: 0, y: 0, width: 375, height: 44),
  styleMask: [.nonactivatingPanel, .titled], backing: .buffered, defer: false)
bar.title = "Neko Agent · " + (canPress ? "버튼 제어 허용" : "보기 전용")
bar.level = .floating
bar.isFloatingPanel = true
bar.hidesOnDeactivate = false
bar.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
let label = NSTextField(labelWithString: picker.titleOfSelectedItem ?? "")
label.frame = NSRect(x: 10, y: 11, width: 280, height: 22)
bar.contentView?.addSubview(label)
let stop = NSButton(title: "중지", target: app, action: #selector(NSApplication.terminate(_:)))
stop.frame = NSRect(x: 295, y: 7, width: 72, height: 30)
bar.contentView?.addSubview(stop)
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
  string(window, kAXTitleAttribute) == initialTitle
    && attr(window, kAXMinimizedAttribute) as? Bool != true
}
struct Item {
  let node: AXUIElement
  let role: String
  let text: String
  let rect: CGRect
}
var refs = [String: Item]()
@MainActor enum Controls {
  static func collect() -> [Item] {
    guard valid(), let frame = bounds(window) else { end("대상 창이 변경되었습니다. 다시 선택해 주세요.") }
    var items = [Item]()
    var pending = [window]
    let deadline = ProcessInfo.processInfo.systemUptime + 1.5
    for _ in 0..<600 {
      guard let node = pending.popLast(), items.count < 100,
        ProcessInfo.processInfo.systemUptime < deadline
      else { break }
      let role = string(node, kAXRoleAttribute)
      if role == "AXTextField" || role == "AXTextArea"
        || string(node, kAXSubroleAttribute) == "AXSecureTextField"
      {
        continue
      }
      if let children = attr(node, kAXChildrenAttribute) as? [AXUIElement] {
        pending.append(contentsOf: children.prefix(200).reversed())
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
    return items
  }
  static func pressable(_ item: Item) -> Bool {
    canPress && ["AXButton", "AXCheckBox", "AXRadioButton"].contains(item.role)
      && attr(item.node, kAXEnabledAttribute) as? Bool == true
  }
  static func snapshot() {
    refs.removeAll()
    let list: [[String: Any]] = collect().map { item in
      let id = UUID().uuidString
      refs[id] = item
      var row: [String: Any] = [
        "ref": id, "role": item.role, "text": item.text, "canPress": pressable(item),
      ]
      if item.role == "AXCheckBox", let value = attr(item.node, kAXValueAttribute) as? NSNumber {
        row["checked"] = value
      }
      return row
    }
    send(["title": initialTitle, "controls": list, "controlAllowed": canPress])
  }
  static func handle(_ line: String) {
    guard let input = try? JSONDecoder().decode([String: String].self, from: Data(line.utf8)),
      let action = input["action"]
    else { end("Invalid request") }
    if action == "snapshot" {
      snapshot()
      return
    }
    guard let ref = input["ref"], let item = refs[ref],
      collect().contains(where: {
        CFEqual($0.node, item.node) && $0.rect == item.rect && $0.text == item.text
          && $0.role == item.role
      })
    else { end("대상이 변경되었습니다.") }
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
    } else if action == "press", pressable(item), valid(),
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
  DispatchQueue.main.async { if !valid() { exit(0) } }
}
DispatchQueue.global().asyncAfter(deadline: .now() + 300) { exit(0) }
DispatchQueue.main.async { Controls.snapshot() }
DispatchQueue.global().async {
  while let line = readLine() { DispatchQueue.main.sync { Controls.handle(line) } }
  exit(0)
}
app.run()
