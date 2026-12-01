// Loopback SOCKS5 CONNECT for Chromium. Network.framework scopes both the
// destination name and the TCP connection to the chosen physical interface.
import Darwin
import Foundation
import Network

let queue = DispatchQueue(label: "physical-route")
let monitors = [NWPathMonitor(requiredInterfaceType: .wiredEthernet),
                NWPathMonitor(requiredInterfaceType: .wifi)]
var interfaces = [NWInterface.InterfaceType: NWInterface]()
var reports = Set<NWInterface.InterfaceType>()
var listener: NWListener?

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

final class Tunnel {
    let client: NWConnection
    let interface: NWInterface
    var remote: NWConnection?
    var closed = false
    var finishedDirections = 0
    var deadline: DispatchWorkItem?

    init(_ client: NWConnection, _ interface: NWInterface) {
        self.client = client
        self.interface = interface
    }

    func close() {
        guard !closed else { return }
        closed = true
        deadline?.cancel()
        client.cancel()
        remote?.cancel()
        client.stateUpdateHandler = nil
        remote?.stateUpdateHandler = nil
    }

    func read(_ count: Int, then: @escaping (Data) -> Void) {
        client.receive(minimumIncompleteLength: count, maximumLength: count) { data, _, _, error in
            guard error == nil, let data = data, data.count == count else { return self.close() }
            then(data)
        }
    }

    func reply(_ bytes: [UInt8], then: @escaping () -> Void) {
        client.send(content: Data(bytes), completion: .contentProcessed { error in
            if error == nil { then() } else { self.close() }
        })
    }

    func start() {
        let timeout = DispatchWorkItem { [weak self] in self?.close() }
        deadline = timeout
        queue.asyncAfter(deadline: .now() + 20, execute: timeout)
        client.stateUpdateHandler = { [weak self] state in
            if case .failed = state { self?.close() }
        }
        client.start(queue: queue)
        read(2) { header in
            guard header[0] == 5, header[1] > 0 else { return self.close() }
            self.read(Int(header[1])) { methods in
                guard methods.contains(0) else { return self.reply([5, 255], then: self.close) }
                self.reply([5, 0], then: self.request)
            }
        }
    }

    func request() {
        read(4) { header in
            guard header[0] == 5, header[1] == 1, header[2] == 0 else { return self.close() }
            switch header[3] {
            case 1:
                self.read(4) { bytes in
                    if let ip = IPv4Address(bytes) { self.connect(.ipv4(ip)) } else { self.close() }
                }
            case 4:
                self.read(16) { bytes in
                    if let ip = IPv6Address(bytes) { self.connect(.ipv6(ip)) } else { self.close() }
                }
            case 3:
                self.read(1) { length in
                    guard length[0] > 0 else { return self.close() }
                    self.read(Int(length[0])) { bytes in
                        guard let name = String(data: bytes, encoding: .utf8), !name.contains("\0") else { return self.close() }
                        self.connect(.name(name, self.interface))
                    }
                }
            default: self.close()
            }
        }
    }

    func connect(_ host: NWEndpoint.Host) {
        read(2) { bytes in
            let number = UInt16(bytes[0]) << 8 | UInt16(bytes[1])
            guard number > 0, let port = NWEndpoint.Port(rawValue: number) else { return self.close() }
            let parameters = NWParameters.tcp
            parameters.requiredInterface = self.interface
            parameters.preferNoProxies = true
            let outbound = NWConnection(host: host, port: port, using: parameters)
            self.remote = outbound
            outbound.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    guard outbound.currentPath?.usesInterfaceType(self.interface.type) == true else { return self.close() }
                    self.deadline?.cancel()
                    self.reply([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]) {
                        self.forward(self.client, outbound)
                        self.forward(outbound, self.client)
                    }
                case .failed, .cancelled: self.close()
                default: break
                }
            }
            outbound.start(queue: queue)
        }
    }

    func forward(_ source: NWConnection, _ destination: NWConnection) {
        source.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, eof, error in
            guard error == nil, !self.closed else { return self.close() }
            destination.send(content: data, contentContext: eof ? .finalMessage : .defaultMessage,
                             isComplete: true, completion: .contentProcessed { error in
                guard error == nil else { return self.close() }
                if eof {
                    self.finishedDirections += 1
                    if self.finishedDirections == 2 { self.close() }
                } else {
                    self.forward(source, destination)
                }
            })
        }
    }
}

func startListener() {
    guard !interfaces.isEmpty else { fail("没有可用的 Wi-Fi 或有线网卡") }
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
    do { listener = try NWListener(using: parameters) }
    catch { fail("无法创建物理网卡直连服务") }
    guard let server = listener else { fail("无法创建监听端口") }
    server.newConnectionHandler = { connection in
        guard let interface = interfaces[.wiredEthernet] ?? interfaces[.wifi] else { return connection.cancel() }
        Tunnel(connection, interface).start()
    }
    server.stateUpdateHandler = { state in
        switch state {
        case .ready:
            guard let port = server.port else { fail("无法获取监听端口") }
            FileHandle.standardOutput.write(Data("\(port.rawValue)\n".utf8))
        case .failed(let error): fail(error.localizedDescription)
        default: break
        }
    }
    server.start(queue: queue)
}

// Closing stdin also stops the helper if the manager exits unexpectedly.
let parent = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: queue)
parent.setEventHandler { var byte: UInt8 = 0; if read(STDIN_FILENO, &byte, 1) <= 0 { exit(0) } }
parent.resume()
for (monitor, type) in zip(monitors, [NWInterface.InterfaceType.wiredEthernet, .wifi]) {
    monitor.pathUpdateHandler = { path in
        interfaces[type] = path.status == .satisfied ? path.availableInterfaces.first { $0.type == type } : nil
        reports.insert(type)
        if reports.count == monitors.count && listener == nil { startListener() }
    }
    monitor.start(queue: queue)
}
dispatchMain()
