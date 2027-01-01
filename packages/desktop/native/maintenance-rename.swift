import Foundation
import CryptoKit
import Darwin
import MachO

// No path arguments: the signed candidate location and reviewed acquisition
// intent determine the exact source/destination pair for each operation.
func fail(_ message: String) throws -> Never { throw NSError(domain: "PaseoMaintenanceRename", code: 1, userInfo: [NSLocalizedDescriptionKey: message]) }
func info(_ path: String) throws -> stat {
  var value = stat()
  if lstat(path, &value) != 0 { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
  return value
}
func canonical(_ path: String) throws {
  guard URL(fileURLWithPath: path).resolvingSymlinksInPath().path == path else { try fail("Aliased maintenance path") }
}
func directory(_ path: String, privateMode: Bool = true) throws -> stat {
  try canonical(path)
  let value = try info(path)
  guard value.st_mode & S_IFMT == S_IFDIR, value.st_uid == getuid(), value.st_mode & 0o022 == 0,
        !privateMode || value.st_mode & 0o777 == 0o700 else { try fail("Untrusted maintenance directory") }
  return value
}
func bytes(_ path: String, limit: Int) throws -> Data {
  let fd = open(path, O_RDONLY | O_NOFOLLOW)
  guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
  defer { close(fd) }
  var before = stat()
  guard fstat(fd, &before) == 0, before.st_mode & S_IFMT == S_IFREG, before.st_uid == getuid(), before.st_nlink == 1,
        before.st_mode & 0o777 == 0o600, before.st_size > 0, before.st_size <= limit else { try fail("Untrusted maintenance record") }
  var data = Data(count: Int(before.st_size))
  let count = data.withUnsafeMutableBytes { raw in read(fd, raw.baseAddress!, raw.count) }
  let named = try info(path)
  guard count == data.count, named.st_dev == before.st_dev, named.st_ino == before.st_ino else { try fail("Maintenance record changed") }
  return data
}
func object(_ data: Data) throws -> [String: Any] {
  guard let result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { try fail("Invalid maintenance object") }
  return result
}
func hash(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
func number(_ object: [String: Any], _ key: String) throws -> UInt64 {
  guard let value = object[key] as? NSNumber, value.doubleValue >= 0, value.doubleValue <= 9007199254740991,
        value.doubleValue.rounded(.down) == value.doubleValue else { try fail("Invalid maintenance identity") }
  return value.uint64Value
}
func identity(_ path: String, _ expected: [String: Any]) throws -> stat {
  let actual = try directory(path)
  guard UInt64(actual.st_dev) == (try number(expected, "dev")), actual.st_ino == (try number(expected, "ino")) else { try fail("Maintenance inode changed") }
  return actual
}
func executablePath() throws -> String {
  var size: UInt32 = 0
  _ = _NSGetExecutablePath(nil, &size)
  var buffer = [CChar](repeating: 0, count: Int(size))
  guard _NSGetExecutablePath(&buffer, &size) == 0 else { try fail("Executable identity unavailable") }
  return URL(fileURLWithPath: String(cString: buffer)).resolvingSymlinksInPath().path
}
func stringIdentity(_ value: stat, _ expected: [String: Any]) -> Bool {
  return expected["dev"] as? String == String(value.st_dev) &&
    expected["ino"] as? String == String(value.st_ino)
}
func swapApps(_ home: String, _ token: String, _ root: String, _ control: String, _ transaction: String) throws {
  let raw = try bytes(control + "/app-exchange-intent.json", limit: 16384), intent = try object(raw)
  let approved = try bytes(control + "/approved-plan.json", limit: 131072)
  let plan = try object(approved), approval = plan["approval"] as? [String: Any], capability = approval?["capability"] as? [String: Any]
  guard hash(raw) == CommandLine.arguments[1], intent["schemaVersion"] as? Int == 1,
        intent["purpose"] as? String == "installed-app-exchange",
        let digest = intent["digest"] as? String, hash(approved) == digest,
        (try bytes(control + "/plan.json", limit: 131072)) == approved,
        plan["appReplacement"] as? String == "atomic-exchange-v1",
        capability?["token"] as? String == token,
        let parentExpected = intent["parent"] as? [String: Any],
        let oldExpected = intent["original"] as? [String: Any],
        let nextExpected = intent["candidate"] as? [String: Any] else { try fail("Untrusted app exchange intent") }
  let lock = control + "/owner.lock"
  _ = try directory(lock)
  let owner = try object(bytes(lock + "/owner.json", limit: 16384))
  guard let marker = owner["marker"] as? [String: Any], let executor = owner["executor"] as? [String: Any],
        let provision = owner["provision"] as? [String: Any], let handoff = owner["handoff"] as? [String: Any],
        marker["planDigest"] as? String == digest, marker["candidateToken"] as? String == token,
        getppid() > 1, (try number(executor, "pid")) == UInt64(getppid()) else { try fail("App exchange owner changed") }
  _ = try identity(root + "/provision.lock", provision)
  _ = try identity(transaction + "/handoff.lock", handoff)
  guard access(control + "/app-exchange-committed.json", F_OK) != 0, errno == ENOENT
    else { try fail("An app exchange commit already exists") }
  let parent = home + "/Documents/Paseo", installed = "Neko Agent.app", staged = ".Paseo-next-" + token + ".app"
  let parentBefore = try directory(parent, privateMode: false)
  let old = try directory(parent + "/" + installed, privateMode: false), next = try directory(parent + "/" + staged, privateMode: false)
  guard old.st_dev == parentBefore.st_dev, next.st_dev == parentBefore.st_dev,
        stringIdentity(parentBefore, parentExpected), stringIdentity(old, oldExpected),
        stringIdentity(next, nextExpected), old.st_ino != next.st_ino else { try fail("App exchange pair is not the original placement") }
  let fd = open(parent, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
  guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
  defer { close(fd) }
  var physicalParent = stat(), namedOld = stat(), namedNext = stat(), unexpectedBackup = stat()
  guard fstat(fd, &physicalParent) == 0, stringIdentity(physicalParent, parentExpected),
        fstatat(fd, installed, &namedOld, AT_SYMLINK_NOFOLLOW) == 0, stringIdentity(namedOld, oldExpected),
        fstatat(fd, staged, &namedNext, AT_SYMLINK_NOFOLLOW) == 0, stringIdentity(namedNext, nextExpected),
        fstatat(fd, ".Paseo-previous-" + token + ".app", &unexpectedBackup, AT_SYMLINK_NOFOLLOW) != 0,
        errno == ENOENT else { try fail("App exchange pair changed") }
  guard renameatx_np(fd, installed, fd, staged, UInt32(RENAME_SWAP)) == 0 else {
    throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
  }
  guard fsync(fd) == 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
  guard fstatat(fd, installed, &namedOld, AT_SYMLINK_NOFOLLOW) == 0, stringIdentity(namedOld, nextExpected),
        fstatat(fd, staged, &namedNext, AT_SYMLINK_NOFOLLOW) == 0, stringIdentity(namedNext, oldExpected)
    else { try fail("App exchange placement uncertain; do not reverse") }
}

func run() throws {
  guard CommandLine.arguments.count == 3, ["owner", "provision", "handoff", "swap-apps"].contains(CommandLine.arguments[2]),
        CommandLine.arguments[1].range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
        true else { try fail("Invalid fixed maintenance operation") }
  let own = try executablePath()
  let suffix = "/Neko Agent.app/Contents/Helpers/paseo-maintenance-rename"
  guard own.hasSuffix(suffix), let boundary = own.range(of: "/.paseo-installed/candidates/", options: .backwards) else { try fail("Not a private candidate helper") }
  let home = String(own[..<boundary.lowerBound]), token = String(own[boundary.upperBound...].dropLast(suffix.count))
  guard token.range(of: "^[a-f0-9]{32}$", options: .regularExpression) != nil else { try fail("Invalid candidate token") }
  _ = try directory(home, privateMode: false)
  let root = home + "/.paseo-installed", control = root + "/maintenance-transactions-v1/" + token, transaction = root + "/daemon-update-v1"
  for parent in [root, root + "/maintenance-transactions-v1", control, transaction] { _ = try directory(parent) }
  if CommandLine.arguments[2] == "swap-apps" {
    try swapApps(home, token, root, control, transaction)
    return
  }
  let raw = try bytes(control + "/acquisition-intent.json", limit: 16384), intent = try object(raw)
  guard hash(raw) == CommandLine.arguments[1], intent["schemaVersion"] as? Int == 1,
        let digest = intent["digest"] as? String, let nonce = intent["nonce"] as? String,
        nonce.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
        let stageIdentity = intent["stage"] as? [String: Any], let locks = intent["locks"] as? [String: [String: Any]],
        let expected = locks[CommandLine.arguments[2]], let ownerHash = intent["ownerHash"] as? String else { try fail("Untrusted acquisition intent") }
  let plan = try bytes(control + "/approved-plan.json", limit: 131072)
  let planObject = try object(plan), approval = planObject["approval"] as? [String: Any], capability = approval?["capability"] as? [String: Any]
  guard hash(plan) == digest, capability?["token"] as? String == token else { try fail("Reviewed maintenance plan changed") }
  let stage = control + "/.acquire-" + nonce, stageInfo = try identity(stage, stageIdentity)
  let ownerStage = stage + "/owner", ownerInstalled = control + "/owner.lock"
  let ownerPath = access(ownerStage, F_OK) == 0 ? ownerStage : ownerInstalled
  _ = try identity(ownerPath, locks["owner"] ?? [:])
  let ownerRaw = try bytes(ownerPath + "/owner.json", limit: 16384), owner = try object(ownerRaw)
  guard hash(ownerRaw) == ownerHash, let marker = owner["marker"] as? [String: Any], marker["planDigest"] as? String == digest,
        marker["candidateToken"] as? String == token else { try fail("Acquisition owner changed") }
  let destinations = ["owner": ownerInstalled, "provision": root + "/provision.lock", "handoff": transaction + "/handoff.lock"]
  let operation = CommandLine.arguments[2], source = stage + "/" + operation, destination = destinations[operation]!
  let before = try identity(source, expected), parent = try directory((destination as NSString).deletingLastPathComponent)
  guard parent.st_dev == stageInfo.st_dev, before.st_dev == parent.st_dev else { try fail("Cross-device maintenance rename") }
  guard renamex_np(source, destination, UInt32(RENAME_EXCL)) == 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
  // Never undo or remove an uncertain result. The journal retains both identities.
  _ = try identity(destination, expected)
  let fromFd = open(stage, O_RDONLY | O_DIRECTORY | O_NOFOLLOW), toFd = open((destination as NSString).deletingLastPathComponent, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
  guard fromFd >= 0, toFd >= 0 else { if fromFd >= 0 { close(fromFd) }; if toFd >= 0 { close(toFd) }; try fail("Cannot sync rename parents") }
  defer { close(fromFd); close(toFd) }
  guard fsync(fromFd) == 0, fsync(toFd) == 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
}
do { try run() } catch { FileHandle.standardError.write(Data(("Maintenance exclusive rename refused: \(error)\n").utf8)); exit(1) }
