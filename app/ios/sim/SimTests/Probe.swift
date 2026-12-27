import Foundation

/// Talks to sim.py over a plain socket: App Transport Security may stop URLSession, and the Info.plist of the test runner
/// is not ours to change.
enum Probe {
    /// What probe.js says of the page, twice a second.
    struct State: Decodable {
        struct Touch: Decodable {
            let count: Int
            let x: Double
            let y: Double
        }
        struct Song: Decodable {
            let title: String
            let x: Double
            let y: Double
        }
        let signedIn: Bool
        /// What the sign-in form holds and says; empty once inside.
        let form: String
        let heading: String
        let nativeBars: Bool
        let barsHeight: Double
        let width: Double
        let scale: Double
        let left: Double
        let top: Double
        let hidden: Bool
        let menu: Bool
        /// How the open dialog begins; empty when there is none.
        let dialog: String
        let songs: [Song]
        let touch: Touch
        let title: String
        /// Of the song that is playing; -1 when none is.
        let time: Double
        /// Seconds since the page said it.
        let age: Double
    }

    static let port: UInt16 = 8099

    static func state() -> State? {
        request("GET", "/state", Data()).flatMap { try? JSONDecoder().decode(State.self, from: $0) }
    }

    static func send(_ path: String, _ body: Data) {
        _ = request("POST", path, body)
    }

    static func keep(_ text: String, as name: String) {
        send("/text?name=\(name)", Data(text.utf8))
    }

    private static func request(_ method: String, _ path: String, _ body: Data) -> Data? {
        let line = socket(AF_INET, SOCK_STREAM, 0)
        guard line >= 0 else { return nil }
        defer { close(line) }
        var address = sockaddr_in()
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = port.bigEndian
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        let connected = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(line, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        guard connected == 0 else { return nil }

        let message = Data("\(method) \(path) HTTP/1.0\r\nContent-Length: \(body.count)\r\n\r\n".utf8) + body
        var sent = 0
        while sent < message.count {
            let count = message[sent...].withUnsafeBytes { write(line, $0.baseAddress, $0.count) }
            guard count > 0 else { return nil }
            sent += count
        }
        var answer = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = read(line, &buffer, buffer.count)
            guard count > 0 else { break }
            answer.append(contentsOf: buffer[..<count])
        }
        guard let end = answer.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        return answer.subdata(in: end.upperBound..<answer.endIndex)
    }
}
