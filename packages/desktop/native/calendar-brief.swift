import EventKit
import Foundation
import CryptoKit

// Only an explicit picker action may request access. Background refresh never prompts.
func output(_ result: [String: Any]) -> Never {
  if let data = try? JSONSerialization.data(withJSONObject: result) {
    FileHandle.standardOutput.write(data)
  }
  exit(0)
}

func digest(_ value: String) -> String {
  SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
}

func calendarKey(_ calendar: EKCalendar) -> String {
  digest(calendar.source.sourceIdentifier + "\u{0}" + calendar.calendarIdentifier)
}

func label(_ text: String?) -> String {
  String((text ?? "").components(separatedBy: .controlCharacters).joined(separator: " ").prefix(180))
}

func day(_ date: Date) -> String {
  let parts = Calendar(identifier: .gregorian).dateComponents([.year, .month, .day], from: date)
  return String(format: "%04d-%02d-%02d", parts.year!, parts.month!, parts.day!)
}

func read(_ store: EKEventStore, _ selection: Set<String>) -> Never {
  let calendars = store.calendars(for: .event)
  if selection.isEmpty {
    let rows = calendars.map { calendar in
      ["id": calendarKey(calendar), "name": label(calendar.title),
       "account": label(calendar.source.title)]
    }
    output(["status":"ready", "calendars":rows])
  }
  let chosen = calendars.filter { selection.contains(calendarKey($0)) }
  // EventKit interprets a nil calendar filter as all calendars.
  if chosen.isEmpty { output(["status":"missing"]) }
  let now = Date()
  let end = Calendar.current.date(byAdding: .day, value: 7, to: now)!
  let predicate = store.predicateForEvents(withStart: now, end: end, calendars: chosen)
  let events = store.events(matching: predicate).filter { event in
    event.status != .canceled && event.endDate > now && event.startDate < end &&
      selection.contains(calendarKey(event.calendar)) &&
      !(event.attendees?.contains(where: { $0.isCurrentUser && $0.participantStatus == .declined }) ?? false)
  }.sorted { $0.startDate < $1.startDate }
  let rows: [[String:Any]] = events.prefix(500).map { event in
    let start = event.startDate!
    let finish = event.endDate!
    let uid = event.calendarItemExternalIdentifier ?? event.calendarItemIdentifier
    return ["id":digest(uid + "\u{0}" + String(Int64((start.timeIntervalSince1970 * 1000).rounded()))),
      "title":label(event.title), "start":start.timeIntervalSince1970 * 1000,
      "end":finish.timeIntervalSince1970 * 1000, "day":day(start), "allDay":event.isAllDay,
      "calendar":calendarKey(event.calendar)]
  }
  output(["status":"ready","events":rows,"partial":chosen.count != selection.count || events.count > rows.count])
}

let args = Array(CommandLine.arguments.dropFirst())
guard args == ["choose"] || (args.first == "events" && args.count > 1) else { exit(2) }
let store = EKEventStore()
let status = EKEventStore.authorizationStatus(for: .event)
let allowed: Bool
if #available(macOS 14, *) { allowed = status == .fullAccess }
else { allowed = status == .authorized }
if allowed { read(store, Set(args.dropFirst())) }
guard status == .notDetermined && args == ["choose"] else { output(["status":"denied"]) }
let reply: EKEventStoreRequestAccessCompletionHandler = { granted, _ in
  if granted { read(store, []) }
  output(["status":"denied"])
}
if #available(macOS 14, *) { store.requestFullAccessToEvents(completion: reply) }
else { store.requestAccess(to: .event, completion: reply) }
RunLoop.main.run()
