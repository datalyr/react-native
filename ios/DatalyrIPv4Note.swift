import Foundation
import Network

/// One small GET to DATALYR over IPv4. When the server asked for it, its answer goes with the
/// event about the install lookup. Every failure is nil: the event is then sent without it.
enum DatalyrIPv4Note {
  static let defaultHost = "api.datalyr.com"
  static let path = "/attribution/ip-echo"
  static let timeLimit: TimeInterval = 3

  /// The body of a 200 answer, or nil. `completion` is called once. `host`: nil for the default
  /// one, which is asked over IPv4 only; any other gets an ordinary HTTPS request.
  /// `userAgent`: the SDK's name and version, nothing about the phone.
  static func request(ticket: String, anonymousId: String, host: String?, userAgent: String, completion: @escaping (String?) -> Void) {
    guard let headers = headers(ticket: ticket, anonymousId: anonymousId, userAgent: userAgent) else { return completion(nil) }
    if let host = host {
      guard let url = URL(string: "https://\(host)\(path)") else { return completion(nil) }
      DatalyrPlainNoteRequest(completion: completion).start(url: url, headers: headers)
    } else {
      guard let parameters = parameters() else { return completion(nil) }
      DatalyrIPv4NoteRequest(completion: completion)
        .start(host: defaultHost, port: 443, parameters: parameters, headers: headers)
    }
  }

  static func headers(ticket: String, anonymousId: String, userAgent: String) -> [(name: String, value: String)]? {
    // Nothing that could start another header line.
    let isPlain = { (text: String) in !text.isEmpty && text.utf8.allSatisfy { $0 > 32 && $0 < 127 } }
    guard isPlain(ticket), isPlain(anonymousId), isPlain(userAgent) else { return nil }
    return [
      ("X-Datalyr-Ticket", ticket),
      ("X-Datalyr-Anonymous-Id", anonymousId),
      ("Accept-Encoding", "identity"),
      ("User-Agent", userAgent),
    ]
  }

  /// TLS with the usual certificate and name check, IPv4 only.
  static func parameters() -> NWParameters? {
    let tls = NWProtocolTLS.Options()
    sec_protocol_options_set_min_tls_protocol_version(tls.securityProtocolOptions, .TLSv12)
    sec_protocol_options_add_tls_application_protocol(tls.securityProtocolOptions, "http/1.1")
    return onlyIPv4(NWParameters(tls: tls))
  }

  static func onlyIPv4(_ parameters: NWParameters) -> NWParameters? {
    guard let ip = parameters.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options else { return nil }
    ip.version = .v4
    return parameters
  }
}

/// The request over a connection of its own: URLSession cannot be told to use IPv4.
final class DatalyrIPv4NoteRequest {
  private let queue = DispatchQueue(label: "com.datalyr.ipv4-note")
  private let timeLimit: TimeInterval
  private var completion: ((String?) -> Void)?
  private var connection: NWConnection?
  private var reader = DatalyrHTTPReader()

  init(timeLimit: TimeInterval = DatalyrIPv4Note.timeLimit, completion: @escaping (String?) -> Void) {
    self.timeLimit = timeLimit
    self.completion = completion
  }

  func start(host: String, port: NWEndpoint.Port, parameters: NWParameters, headers: [(name: String, value: String)]) {
    let lines = ["GET \(DatalyrIPv4Note.path) HTTP/1.1", "Host: \(host)", "Connection: close"]
      + headers.map { "\($0.name): \($0.value)" }
    let request = Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8)

    // The connection holds this object until finish().
    let connection = NWConnection(host: .name(host, nil), port: port, using: parameters)
    connection.stateUpdateHandler = { state in
      switch state {
      case .ready:
        connection.send(content: request, completion: .contentProcessed { error in
          if error != nil { self.finish(nil) }
        })
        self.receive()
      case .waiting, .failed, .cancelled:
        self.finish(nil)
      default:
        break
      }
    }
    queue.async {
      self.connection = connection
      connection.start(queue: self.queue)
    }
    queue.asyncAfter(deadline: .now() + timeLimit) { [weak self] in self?.finish(nil) }
  }

  private func receive() {
    connection?.receive(minimumIncompleteLength: 1, maximumLength: DatalyrHTTPReader.maxBytes) { data, _, isComplete, error in
      guard self.connection != nil else { return }
      switch self.reader.add(data ?? Data(), ended: isComplete || error != nil) {
      case .needsMore: self.receive()
      case .done(200, let body): self.finish(String(data: body, encoding: .utf8))
      case .done, .failed: self.finish(nil)
      }
    }
  }

  /// On `queue`. The first call counts.
  private func finish(_ body: String?) {
    guard let completion = completion else { return }
    self.completion = nil
    connection?.stateUpdateHandler = nil
    connection?.cancel()
    connection = nil
    completion(body)
  }
}

/// An ordinary HTTPS request with the same limits: no redirect, cookie or cache.
final class DatalyrPlainNoteRequest: NSObject, URLSessionDataDelegate {
  private let completion: (String?) -> Void
  private var body = Data()

  init(completion: @escaping (String?) -> Void) {
    self.completion = completion
  }

  static func configuration() -> URLSessionConfiguration {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpCookieStorage = nil
    configuration.httpShouldSetCookies = false
    configuration.urlCredentialStorage = nil
    configuration.urlCache = nil
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.timeoutIntervalForRequest = DatalyrIPv4Note.timeLimit
    configuration.timeoutIntervalForResource = DatalyrIPv4Note.timeLimit
    configuration.tlsMinimumSupportedProtocolVersion = .TLSv12
    return configuration
  }

  func start(url: URL, headers: [(name: String, value: String)]) {
    var request = URLRequest(url: url)
    for header in headers { request.setValue(header.value, forHTTPHeaderField: header.name) }
    // The session holds this object until it is invalidated.
    let session = URLSession(configuration: Self.configuration(), delegate: self, delegateQueue: nil)
    session.dataTask(with: request).resume()
    session.finishTasksAndInvalidate()
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    body.append(data)
    if body.count > DatalyrHTTPReader.maxBytes { dataTask.cancel() }
  }

  /// Called once per task, after a cancel too.
  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    let isGood = error == nil && (task.response as? HTTPURLResponse)?.statusCode == 200
    completion(isGood ? String(data: body, encoding: .utf8) : nil)
  }
}
