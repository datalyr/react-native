// Tests of the Swift code that needs no app: the HTTP reader, and the IPv4 request against a
// server on this machine. Run by scripts/check-ios-note.sh. Never contacts another machine.
import Foundation
import Network

var failures = 0
var checks = 0
func expect<T: Equatable>(_ actual: T, _ expected: T, _ what: String) {
  checks += 1
  guard actual != expected else { return }
  failures += 1
  print("FAILED: \(what)\n  expected \(expected)\n  got      \(actual)")
}

// MARK: - The reader

typealias Progress = DatalyrHTTPReader.Progress

/// The answer given in one piece, then the end of the connection.
func read(_ text: String, ended: Bool = true) -> Progress {
  var reader = DatalyrHTTPReader()
  return reader.add(Data(text.utf8), ended: ended)
}
/// The answer given byte by byte. The connection stays open.
func readSlowly(_ text: String) -> Progress {
  var reader = DatalyrHTTPReader()
  var progress = Progress.needsMore
  for byte in text.utf8 {
    guard progress == .needsMore else { break }
    progress = reader.add(Data([byte]), ended: false)
  }
  return progress
}
func good(_ body: String) -> Progress { .done(status: 200, body: Data(body.utf8)) }

let json = #"{"family":"v4","token":"v2.a.b"}"#
let withLength = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCONTENT-LENGTH:  \(json.utf8.count) \r\n\r\n\(json)"
let inChunks = "HTTP/1.1 200 OK\r\nTransfer-Encoding: Chunked\r\n\r\n5\r\n\(json.prefix(5))\r\n"
  + "\(String(json.utf8.count - 5, radix: 16).uppercased());name=value\r\n\(json.dropFirst(5))\r\n0\r\nTrailer: x\r\n\r\n"

for (name, answer) in [("content-length", withLength), ("chunked", inChunks)] {
  expect(read(answer), good(json), "\(name), in one piece")
  expect(readSlowly(answer), good(json), "\(name), byte by byte, done before the connection ends")
  for cut in 1..<answer.utf8.count {
    let start = String(decoding: Array(answer.utf8)[..<cut], as: UTF8.self)
    if read(start) != .failed || read(start, ended: false) != .needsMore {
      expect(cut, -1, "\(name), cut after this many bytes: must wait, and fail at the end")
    }
  }
}
expect(read("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"), good(""), "an empty body")
expect(read("HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\n\r\n"), .done(status: 404, body: Data()), "not 200: done without its body")
expect(read("HTTP/1.1 301 Moved\r\nLocation: https://example.com/\r\n\r\n"), .done(status: 301, body: Data()), "a redirect is only a status")

let head = "HTTP/1.1 200 OK\r\n"
for (name, answer) in [
  ("no length and not chunked", "\(head)\r\n\(json)"),
  ("a length and chunked", "\(head)Content-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n"),
  ("two lengths", "\(head)Content-Length: 1\r\nContent-Length: 2\r\n\r\nab"),
  ("a negative length", "\(head)Content-Length: -1\r\n\r\n"),
  ("a length with a sign", "\(head)Content-Length: +1\r\n\r\na"),
  ("a length that is no number", "\(head)Content-Length: ten\r\n\r\n"),
  ("a length over the limit", "\(head)Content-Length: 8193\r\n\r\n"),
  ("another transfer encoding", "\(head)Transfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n"),
  ("a chunk size that is no number", "\(head)Transfer-Encoding: chunked\r\n\r\nxyz\r\n"),
  ("a negative chunk size", "\(head)Transfer-Encoding: chunked\r\n\r\n-1\r\n"),
  ("an empty chunk size", "\(head)Transfer-Encoding: chunked\r\n\r\n\r\n"),
  ("a chunk size over the limit", "\(head)Transfer-Encoding: chunked\r\n\r\nFFFFFFFF\r\n"),
  ("a chunk longer than its size", "\(head)Transfer-Encoding: chunked\r\n\r\n1\r\nabc\r\n0\r\n\r\n"),
  ("a header without a colon", "\(head)Content-Length\r\n\r\n"),
  ("not HTTP", "hello\r\n\r\n"),
  ("HTTP/2", "HTTP/2 200 OK\r\nContent-Length: 0\r\n\r\n"),
  ("a status that is no number", "HTTP/1.1 abc OK\r\nContent-Length: 0\r\n\r\n"),
  ("nothing", ""),
] {
  expect(read(answer), .failed, name)
}
for name in ["one line", "many pieces"] {
  var reader = DatalyrHTTPReader()
  var progress = Progress.needsMore
  let piece = Data(repeating: 97, count: name == "one line" ? 8193 : 1000)
  for _ in 0..<9 where progress == .needsMore { progress = reader.add(piece, ended: false) }
  expect(progress, .failed, "more than 8 KB without an end, \(name)")
}

// MARK: - The request

let queue = DispatchQueue(label: "test")

/// A plain TCP server on this machine that answers every connection with `pieces`, one at a time.
final class Server {
  let listener: NWListener
  private(set) var received = Data()
  private(set) var connections = 0
  private var open: [NWConnection] = []

  init(address: String = "127.0.0.1", pieces: [String], closes: Bool = false) {
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: NWEndpoint.Host(address), port: .any)
    listener = try! NWListener(using: parameters)
    let ready = DispatchSemaphore(value: 0)
    listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
    listener.newConnectionHandler = { connection in
      self.connections += 1
      self.open.append(connection)
      connection.start(queue: queue)
      connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { data, _, _, _ in
        self.received.append(data ?? Data())
        self.receiveMore(connection)
        for piece in pieces { connection.send(content: Data(piece.utf8), completion: .idempotent) }
        if closes { connection.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .idempotent) }
      }
    }
    listener.start(queue: queue)
    ready.wait()
  }
  private func receiveMore(_ connection: NWConnection) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { data, _, isComplete, error in
      self.received.append(data ?? Data())
      if !isComplete, error == nil { self.receiveMore(connection) }
    }
  }
  var port: NWEndpoint.Port { listener.port! }
  var bytes: [UInt8] { queue.sync { [UInt8](received) } }
  var text: String { queue.sync { String(decoding: received, as: UTF8.self) } }
  var count: Int { queue.sync { connections } }
}

let ticket = "t1.dGlja2V0.c2ln"
let userAgent = "DatalyrSDK-ReactNative/1.2.3"
let anonymousId = "anon_2b6f0c1e-1111-4222-8333-444455556666"

/// The answers of one request, all that came within `watch` seconds, and how long the first took.
func ask(host: String = "127.0.0.1", port: NWEndpoint.Port, timeLimit: TimeInterval = 3, watch: TimeInterval = 0.2) -> (answers: [String?], seconds: TimeInterval) {
  var answers: [String?] = []
  var seconds: TimeInterval = 0
  let first = DispatchSemaphore(value: 0)
  let started = Date()
  let request = DatalyrIPv4NoteRequest(timeLimit: timeLimit) { body in
    queue.sync {
      answers.append(body)
      if answers.count == 1 { seconds = Date().timeIntervalSince(started); first.signal() }
    }
  }
  request.start(host: host, port: port, parameters: DatalyrIPv4Note.onlyIPv4(.tcp)!,
                headers: DatalyrIPv4Note.headers(ticket: ticket, anonymousId: anonymousId, userAgent: userAgent)!)
  if first.wait(timeout: .now() + 10) == .timedOut { print("FAILED: no answer at all"); exit(1) }
  withExtendedLifetime(request) { Thread.sleep(forTimeInterval: watch) }
  return (queue.sync { answers }, seconds)
}

let lengthServer = Server(pieces: [String(withLength.prefix(40)), String(withLength.dropFirst(40))])
expect(ask(port: lengthServer.port).answers, [json], "a good answer, in two pieces, on a connection that stays open")
expect(lengthServer.text,
       "GET /attribution/ip-echo HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n"
         + "X-Datalyr-Ticket: \(ticket)\r\nX-Datalyr-Anonymous-Id: \(anonymousId)\r\nAccept-Encoding: identity\r\nUser-Agent: \(userAgent)\r\n\r\n",
       "what is sent: these headers and no others")
expect(ask(port: Server(pieces: [withLength]).port, timeLimit: 0.4, watch: 0.6).answers, [json], "a good answer, and later the time limit: one answer")
expect(ask(port: Server(pieces: [inChunks], closes: true).port).answers, [json], "a chunked answer, then the end")

let redirecting = Server(pieces: ["HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1/\r\nContent-Length: 0\r\n\r\n"])
expect(ask(port: redirecting.port).answers, [nil], "a redirect: nothing")
expect(redirecting.count, 1, "a redirect is not followed")
expect(ask(port: Server(pieces: ["HTTP/1.1 400 Bad Request\r\nContent-Length: \(json.utf8.count)\r\n\r\n\(json)"]).port).answers, [nil], "400: nothing")
expect(ask(port: Server(pieces: [String(withLength.dropLast())], closes: true).port).answers, [nil], "closed before the last byte: nothing")

for (name, pieces) in [("an answer that never comes", []), ("an answer that never ends", [String(withLength.dropLast())])] as [(String, [String])] {
  let slow = ask(port: Server(pieces: pieces).port, timeLimit: 0.4, watch: 0.6)
  expect(slow.answers, [nil], "\(name): nothing, once")
  expect(slow.seconds >= 0.3 && slow.seconds < 1.5, true, "\(name): given up at the limit (\(slow.seconds) s)")
}

let closed = Server(pieces: [])
let closedPort = closed.port
closed.listener.cancel()
Thread.sleep(forTimeInterval: 0.2)
let refused = ask(port: closedPort)
expect(refused.answers, [nil], "no connection possible: nothing")
expect(refused.seconds < 2, true, "no connection possible: at once, not at the limit (\(refused.seconds) s)")

let onlyIPv6 = Server(address: "::1", pieces: [withLength])
expect(ask(host: "localhost", port: onlyIPv6.port).answers, [nil], "a server that is there over IPv6 only is not reached")
expect(onlyIPv6.count, 0, "never over IPv6")

/// What the first TLS message offers. It is sent in the clear, so the server needs no certificate.
func offered(in hello: [UInt8]) -> (versions: [Int], protocols: [String])? {
  var position = 0
  func number(_ size: Int) -> Int? {
    guard position + size <= hello.count else { return nil }
    defer { position += size }
    return hello[position..<(position + size)].reduce(0) { $0 << 8 | Int($1) }
  }
  func skip(_ size: Int?) -> Bool { position += size ?? hello.count; return position <= hello.count }
  // Record and handshake headers, version and random; then session id, ciphers, compression.
  guard hello.first == 22, skip(5 + 4 + 2 + 32), skip(number(1)), skip(number(2)), skip(number(1)), let size = number(2) else { return nil }
  let end = position + size
  guard end <= hello.count else { return nil }
  var versions: [Int] = []
  var protocols: [String] = []
  while position < end {
    guard let type = number(2), let length = number(2) else { return nil }
    let next = position + length
    guard next <= end else { return nil }
    if type == 43 {
      _ = number(1)
      while position < next, let version = number(2) { versions.append(version) }
    } else if type == 16 {
      _ = number(2)
      while position < next, let count = number(1), position + count <= next {
        protocols.append(String(decoding: hello[position..<(position + count)], as: UTF8.self))
        position += count
      }
    }
    position = next
  }
  return (versions, protocols)
}
let tlsServer = Server(pieces: [])
let tlsRequest = DatalyrIPv4NoteRequest(timeLimit: 0.5) { _ in }
tlsRequest.start(host: "localhost", port: tlsServer.port, parameters: DatalyrIPv4Note.parameters()!, headers: [])
Thread.sleep(forTimeInterval: 0.7)
let offer = offered(in: tlsServer.bytes)
// Values such as 0x5a5a stand for nothing: they are there so that servers keep ignoring unknown ones.
expect(offer?.versions.filter { $0 & 0x0f0f != 0x0a0a }.sorted(), [0x0303, 0x0304], "TLS 1.2 and 1.3 are offered, nothing older")
expect(offer?.protocols, ["http/1.1"], "HTTP/1.1 is the only protocol offered")

let ip = DatalyrIPv4Note.parameters()?.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options
expect(ip.map { "\($0.version)" }, "\(NWProtocolIP.Options.Version.v4)", "the real request is IPv4 only")
expect(DatalyrIPv4Note.timeLimit, 3, "the time limit")
for bad in ["", "a b", "a\r\nX: y", "é"] {
  expect(DatalyrIPv4Note.headers(ticket: bad, anonymousId: anonymousId, userAgent: userAgent) == nil, true, "a ticket that is no header value")
  expect(DatalyrIPv4Note.headers(ticket: ticket, anonymousId: bad, userAgent: userAgent) == nil, true, "an id that is no header value")
  expect(DatalyrIPv4Note.headers(ticket: ticket, anonymousId: anonymousId, userAgent: bad) == nil, true, "a name that is no header value")
}

let plain = DatalyrPlainNoteRequest.configuration()
expect([plain.httpCookieStorage == nil, plain.urlCache == nil, plain.httpShouldSetCookies, plain.timeoutIntervalForResource == 3],
       [true, true, false, true], "the ordinary request: no cookies, no cache, the same limit")

/// The same through the ordinary request.
func askPlainly(_ server: Server) -> [String?] {
  var answers: [String?] = []
  let first = DispatchSemaphore(value: 0)
  DatalyrPlainNoteRequest { body in
    queue.sync { answers.append(body) }
    first.signal()
  }.start(url: URL(string: "http://127.0.0.1:\(server.port)\(DatalyrIPv4Note.path)")!,
          headers: DatalyrIPv4Note.headers(ticket: ticket, anonymousId: anonymousId, userAgent: userAgent)!)
  if first.wait(timeout: .now() + 10) == .timedOut { print("FAILED: no answer at all"); exit(1) }
  Thread.sleep(forTimeInterval: 0.2)
  return queue.sync { answers }
}
let plainServer = Server(pieces: [withLength])
expect(askPlainly(plainServer), [json], "the ordinary request: a good answer")
expect(plainServer.text.contains("\r\nX-Datalyr-Ticket: \(ticket)\r\n"), true, "the ordinary request: the ticket")
expect(plainServer.text.contains("\r\nX-Datalyr-Anonymous-Id: \(anonymousId)\r\n"), true, "the ordinary request: the id")
expect(plainServer.text.components(separatedBy: "\r\n").filter { $0.lowercased().hasPrefix("user-agent:") }, ["User-Agent: \(userAgent)"],
       "the ordinary request: the SDK's name and version instead of the system's text, which describes the phone")
let target = Server(pieces: [withLength])
expect(askPlainly(Server(pieces: ["HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:\(target.port)/\r\nContent-Length: 0\r\n\r\n"])), [nil], "the ordinary request: a redirect gives nothing")
expect(target.count, 0, "the ordinary request: a redirect is not followed")
expect(askPlainly(Server(pieces: ["HTTP/1.1 200 OK\r\nContent-Length: 9000\r\n\r\n" + String(repeating: "a", count: 9000)])), [nil], "the ordinary request: more than 8 KB")
expect(askPlainly(Server(pieces: ["HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\n\r\n{}"])), [nil], "the ordinary request: 404")

print(failures == 0 ? "\(checks) checks passed" : "\(failures) of \(checks) checks failed")
exit(failures == 0 ? 0 : 1)
