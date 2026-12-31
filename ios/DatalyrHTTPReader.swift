import Foundation

/// Reads one HTTP/1.1 answer from its bytes as they arrive. No network, so it can be tested alone
/// (tests/ios).
struct DatalyrHTTPReader {
  enum Progress: Equatable {
    case needsMore
    /// `body` is empty for any status but 200: nobody reads it.
    case done(status: Int, body: Data)
    case failed
  }

  static let maxBytes = 8 * 1024

  private var bytes: [UInt8] = []

  /// `ended`: the other side closed the connection, nothing more will come.
  mutating func add(_ data: Data, ended: Bool) -> Progress {
    guard bytes.count + data.count <= Self.maxBytes else { return .failed }
    bytes.append(contentsOf: data)
    let progress = read()
    return ended && progress == .needsMore ? .failed : progress
  }

  private func read() -> Progress {
    var position = 0
    guard let statusLine = line(at: &position) else { return .needsMore }
    guard let status = Self.status(from: statusLine) else { return .failed }

    var length: Int?
    var chunked = false
    while true {
      guard let header = line(at: &position) else { return .needsMore }
      if header.isEmpty { break }
      guard let colon = header.firstIndex(of: ":"), colon != header.startIndex else { return .failed }
      let name = header[..<colon].lowercased()
      let value = header[header.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      switch name {
      case "content-length":
        guard length == nil, let count = Self.number(value, radix: 10) else { return .failed }
        length = count
      case "transfer-encoding":
        guard !chunked, value.lowercased() == "chunked" else { return .failed }
        chunked = true
      default:
        break
      }
    }

    guard status == 200 else { return .done(status: status, body: Data()) }
    if chunked { return length == nil ? readChunks(at: position) : .failed }
    guard let length = length, length <= Self.maxBytes else { return .failed }
    guard bytes.count - position >= length else { return .needsMore }
    return .done(status: status, body: Data(bytes[position..<(position + length)]))
  }

  private func readChunks(at start: Int) -> Progress {
    var position = start
    var body = Data()
    while true {
      guard let sizeLine = line(at: &position) else { return .needsMore }
      let size = sizeLine.prefix { $0 != ";" }.trimmingCharacters(in: .whitespaces)
      guard let count = Self.number(size, radix: 16), count <= Self.maxBytes else { return .failed }
      if count == 0 { break }
      guard bytes.count - position >= count + 2 else { return .needsMore }
      let end = position + count
      guard bytes[end] == 13, bytes[end + 1] == 10 else { return .failed }
      body.append(contentsOf: bytes[position..<end])
      position = end + 2
    }
    // Trailers, up to the empty line that ends the answer.
    while true {
      guard let trailer = line(at: &position) else { return .needsMore }
      if trailer.isEmpty { return .done(status: 200, body: body) }
    }
  }

  /// The line at `position` without its CR LF, and moves behind it. nil: not all of it is here.
  private func line(at position: inout Int) -> String? {
    var index = position
    while index + 1 < bytes.count {
      if bytes[index] == 13, bytes[index + 1] == 10 {
        let text = String(decoding: bytes[position..<index], as: UTF8.self)
        position = index + 2
        return text
      }
      index += 1
    }
    return nil
  }

  private static func status(from line: String) -> Int? {
    let parts = line.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: false)
    guard parts.count >= 2, parts[0] == "HTTP/1.1" || parts[0] == "HTTP/1.0", parts[1].count == 3 else { return nil }
    return number(String(parts[1]), radix: 10)
  }

  /// Digits only: Int() alone would also take a sign.
  private static func number(_ text: String, radix: Int) -> Int? {
    guard !text.isEmpty, text.utf8.count <= 8, !text.hasPrefix("+"), !text.hasPrefix("-") else { return nil }
    return Int(text, radix: radix)
  }
}
