import Foundation
import CryptoKit
import Darwin

struct Request: Decodable {
  let action: String?
  let destination: [String]?
  let root: String
  let rootDev: String
  let rootIno: String
  let parts: [String]
  let expectedSha256: String
  let before: String
  let after: String
}
struct EditError: Error { let message: String; init(_ message: String) { self.message = message } }
// Limits come from the daemon's shared policy, never from the edit payload.
func policyLimit(_ name: String) -> Int {
  guard let raw = ProcessInfo.processInfo.environment[name], let value = Int(raw), value > 0 else { exit(64) }
  return value
}
let maxFile = policyLimit("NEKO_FILE_BYTES")
let maxSnippet = policyLimit("NEKO_SNIPPET_BYTES")
let maxDepth = policyLimit("NEKO_PATH_DEPTH")
let maxRequest = policyLimit("NEKO_REQUEST_BYTES")
let flags = O_NOFOLLOW | O_CLOEXEC
func hash(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
func same(_ a: stat, _ b: stat) -> Bool { a.st_dev == b.st_dev && a.st_ino == b.st_ino }
func stamp(_ fd: Int32) throws -> stat {
  var result = stat()
  guard fstat(fd, &result) == 0 else { throw EditError("Filesystem identity changed") }
  return result
}
func named(_ fd: Int32, _ path: String) throws -> stat {
  var result = stat()
  guard fstatat(fd, path, &result, AT_SYMLINK_NOFOLLOW) == 0 else { throw EditError("The file path changed") }
  return result
}
func sameContentStamp(_ a: stat, _ b: stat) -> Bool {
  same(a, b) && a.st_nlink == b.st_nlink && a.st_size == b.st_size && a.st_mode == b.st_mode &&
    a.st_uid == b.st_uid && a.st_gid == b.st_gid &&
    a.st_mtimespec.tv_sec == b.st_mtimespec.tv_sec && a.st_mtimespec.tv_nsec == b.st_mtimespec.tv_nsec
}
func valid(_ part: String) -> Bool {
  !part.isEmpty && part.utf8.count <= 255 && !part.contains("/") && !part.contains("\\") &&
  part != "." && part != ".." &&
  part.range(of: #"^[A-Za-z]:|[\x00-\x1f\x7f]"#, options: .regularExpression) == nil
}
func text(_ bytes: Data) -> Bool {
  String(data: bytes, encoding: .utf8) != nil && !bytes.contains { $0 < 32 && ![9, 10, 13].contains($0) || $0 == 127 }
}
func plain(_ file: stat, _ root: stat) -> Bool {
  file.st_dev == root.st_dev && file.st_uid == getuid() && file.st_nlink == 1 &&
    file.st_mode & S_IFMT == S_IFREG && file.st_mode & 0o7000 == 0 &&
    file.st_size >= 0 && file.st_size <= maxFile
}
func contents(_ fd: Int32, _ before: stat, _ root: stat) throws -> Data {
  guard plain(before, root) else { throw EditError("Only existing, regular owner-writable source text is supported") }
  var data = Data(count: Int(before.st_size) + 1)
  var offset = 0
  while offset < data.count {
    let remaining = data.count - offset
    let count = data.withUnsafeMutableBytes { raw in pread(fd, raw.baseAddress!.advanced(by: offset), remaining, off_t(offset)) }
    if count < 0 && errno == EINTR { continue }
    guard count >= 0 else { throw EditError("Could not verify source text") }
    if count == 0 { break }
    offset += count
  }
  guard offset == Int(before.st_size), sameContentStamp(before, try stamp(fd)) else { throw EditError("The source file changed") }
  data.removeSubrange(offset..<data.count)
  guard text(data) else { throw EditError("Only UTF-8 source text can be edited") }
  return data
}
func writeAll(_ fd: Int32, _ data: Data) throws {
  var offset = 0
  while offset < data.count {
    let count = data.withUnsafeBytes { raw in write(fd, raw.baseAddress!.advanced(by: offset), raw.count - offset) }
    if count < 0 && errno == EINTR { continue }
    guard count > 0 else { throw EditError("Could not stage the exact edit") }
    offset += count
  }
}
func edit(_ q: Request) throws -> String {
  guard q.root.hasPrefix("/"), q.root.range(of: "[\\u{0}]", options: .literal) == nil,
    q.parts.count > 0, q.parts.count <= maxDepth, q.parts.allSatisfy(valid),
    q.expectedSha256.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
    (q.action != nil || (!q.before.isEmpty && q.before != q.after)), q.before.utf8.count <= maxSnippet, q.after.utf8.count <= ((q.action == "create" || q.action == "replace") ? maxFile : maxSnippet),
    text(Data(q.before.utf8)), text(Data(q.after.utf8)) else { throw EditError("Invalid exact edit request") }
  var descriptors: [Int32] = []
  defer { for fd in descriptors.reversed() { close(fd) } }
  let rootFD = open(q.root, O_RDONLY | O_DIRECTORY | flags)
  guard rootFD >= 0 else { throw EditError("The granted workspace is unavailable") }
  descriptors.append(rootFD)
  let root = try stamp(rootFD)
  guard String(root.st_dev) == q.rootDev, String(root.st_ino) == q.rootIno else { throw EditError("The granted workspace changed") }
  var parent = rootFD
  for piece in q.parts.dropLast() {
    let next = openat(parent, piece, O_RDONLY | O_DIRECTORY | flags)
    guard next >= 0 else { throw EditError("Project directory cannot be followed") }
    descriptors.append(next)
    guard try stamp(next).st_dev == root.st_dev else { throw EditError("Cross-filesystem edits are not supported") }
    parent = next
  }
  let name = q.parts.last!
  func recheckPath() throws {
    guard same(root, try named(AT_FDCWD, q.root)) else { throw EditError("Project changed") }
    for (index, piece) in q.parts.dropLast().enumerated() {
      guard same(try named(descriptors[index], piece), try stamp(descriptors[index + 1])) else {
        throw EditError("The workspace path changed")
      }
    }
  }
  func admit() throws {
    print("ready")
    fflush(stdout)
    guard readLine() == "commit" else { throw EditError("Authorization ended before commit") }
    try recheckPath()
  }
  func create(_ data: Data, _ parts: [String]) throws -> String {
    guard !parts.isEmpty, parts.count <= maxDepth, parts.allSatisfy(valid) else { throw EditError("Invalid destination") }
    var dir = rootFD
    for piece in parts.dropLast() {
      let next = openat(dir, piece, O_RDONLY | O_DIRECTORY | flags)
      guard next >= 0 else { throw EditError("Invalid destination folder") }
      descriptors.append(next)
      guard try stamp(next).st_dev == root.st_dev else { throw EditError("Destination mount changed") }
      dir = next
    }
    let temp = ".paseo-create-" + UUID().uuidString
    let fd = openat(dir, temp, O_WRONLY | O_CREAT | O_EXCL | flags, 0o600)
    guard fd >= 0 else { throw EditError("Cannot stage new file") }
    defer { close(fd); _ = unlinkat(dir, temp, 0) }
    try writeAll(fd, data)
    guard fsync(fd) == 0, same(try stamp(fd), try named(dir, temp)),
      renameatx_np(dir, temp, dir, parts.last!, UInt32(RENAME_EXCL)) == 0 else {
      throw EditError("Cannot create file without overwriting an existing path")
    }
    return hash(data)
  }
  if q.action == "create" {
    try admit()
    return try create(Data(q.after.utf8), q.parts)
  }
  let oldFD = openat(parent, name, O_RDONLY | O_NONBLOCK | flags)
  guard oldFD >= 0 else { throw EditError("Edit requires an existing regular file, not a link") }
  descriptors.append(oldFD)
  let old = try stamp(oldFD)
  guard old.st_mode & 0o200 != 0 else { throw EditError("The source file is not writable") }
  let original = try contents(oldFD, old, root)
  guard hash(original) == q.expectedSha256 else { throw EditError("Expected file SHA-256 does not match; read the current file first") }
  var replacement = original
  switch q.action {
  case "copy", "delete":
    try admit()
    guard sameContentStamp(old, try named(parent, name)), hash(try contents(oldFD, old, root)) == q.expectedSha256 else {
      throw EditError("File changed before commit")
    }
    if q.action == "copy" { return try create(original, q.destination ?? []) }
    let tomb = ".paseo-delete-" + UUID().uuidString
    guard renameatx_np(parent, name, parent, tomb, UInt32(RENAME_EXCL)) == 0 else {
      throw EditError("Cannot stage deletion")
    }
    do {
      guard sameContentStamp(old, try named(parent, tomb)),
        hash(try contents(oldFD, old, root)) == q.expectedSha256,
        unlinkat(parent, tomb, 0) == 0 else { throw EditError("Changed during deletion") }
    } catch {
      if renameatx_np(parent, tomb, parent, name, UInt32(RENAME_EXCL)) != 0 {
        throw EditError("Inspect retained file " + tomb)
      }
      throw error
    }
    return q.expectedSha256
  case "replace":
    replacement = Data(q.after.utf8)
  case nil:
    let needle = Data(q.before.utf8)
    guard let match = original.range(of: needle), original.range(of: needle, in: (match.lowerBound + 1)..<original.count) == nil else {
      throw EditError("The source snippet must match exactly once")
    }
    replacement.replaceSubrange(match, with: q.after.utf8)
    guard !replacement.isEmpty, replacement.count <= maxFile else { throw EditError("Edited source text would be empty or exceed the size limit") }
  default: throw EditError("Unknown file action")
  }
  let scratchName = ".paseo-edit-" + UUID().uuidString.lowercased()
  guard mkdirat(parent, scratchName, 0o700) == 0 else { throw EditError("Could not allocate private edit staging") }
  var shouldKeepScratch = false
  let scratch = openat(parent, scratchName, O_RDONLY | O_DIRECTORY | flags)
  guard scratch >= 0 else { throw EditError("Could not pin edit staging") }
  descriptors.append(scratch)
  let scratchInfo = try stamp(scratch)
  guard scratchInfo.st_dev == root.st_dev, scratchInfo.st_uid == getuid(), scratchInfo.st_mode & 0o777 == 0o700 else {
    throw EditError("Private edit staging changed")
  }
  defer {
    if !shouldKeepScratch, let still = try? named(parent, scratchName), same(still, scratchInfo) {
      _ = unlinkat(scratch, "replacement", 0); _ = unlinkat(parent, scratchName, AT_REMOVEDIR)
    }
  }
  let newFD = openat(scratch, "replacement", O_WRONLY | O_CREAT | O_EXCL | flags, 0o600)
  guard newFD >= 0 else { throw EditError("Could not stage edit bytes") }
  descriptors.append(newFD)
  try writeAll(newFD, replacement)
  guard fchown(newFD, old.st_uid, old.st_gid) == 0, fchmod(newFD, old.st_mode & 0o777) == 0,
    fcopyfile(oldFD, newFD, nil, copyfile_flags_t(COPYFILE_ACL | COPYFILE_XATTR)) == 0, fsync(newFD) == 0 else {
    throw EditError("Could not preserve edit permissions")
  }
  let next = try stamp(newFD)
  print("ready")
  fflush(stdout)
  guard readLine() == "commit" else { throw EditError("Owner authorization ended before edit commit") }
  // Re-check the entire physically anchored path before committing. An external
  // writer that races between the last check and exchange cannot destroy its
  // displaced file: on uncertainty, leave that file in private staging.
  guard same(root, try named(AT_FDCWD, q.root)), sameContentStamp(old, try named(parent, name)),
    sameContentStamp(old, try stamp(oldFD)), hash(try contents(oldFD, old, root)) == q.expectedSha256,
    same(next, try named(scratch, "replacement")) else { throw EditError("The source changed before commit") }
  for (index, piece) in q.parts.dropLast().enumerated() {
    guard same(try named(descriptors[index], piece), try stamp(descriptors[index + 1])) else { throw EditError("The workspace path changed") }
  }
  guard renameatx_np(scratch, "replacement", parent, name, UInt32(RENAME_SWAP)) == 0 else { throw EditError("Safe atomic exchange is unavailable on this filesystem") }
  shouldKeepScratch = true
  do {
    guard sameContentStamp(old, try named(scratch, "replacement")),
      sameContentStamp(next, try named(parent, name)), hash(try contents(oldFD, old, root)) == q.expectedSha256,
      fsync(parent) == 0, fsync(scratch) == 0 else { throw EditError("Exchange verification changed") }
  } catch {
    throw EditError("Edit outcome is uncertain. The displaced file was retained in " + scratchName + "; inspect before retrying.")
  }
  shouldKeepScratch = false
  return hash(replacement)
}
do {
  guard CommandLine.arguments.count == 1 else { throw EditError("No command arguments are permitted") }
  let input = Data((readLine() ?? "").utf8)
  guard input.count <= maxRequest else { throw EditError("Oversized edit request") }
  let q = try JSONDecoder().decode(Request.self, from: input)
  print(try edit(q))
} catch let error as EditError {
  FileHandle.standardError.write(Data((error.message + "\n").utf8))
  exit(1)
} catch {
  FileHandle.standardError.write(Data("The exact edit could not be verified; do not retry blindly.\n".utf8))
  exit(1)
}
