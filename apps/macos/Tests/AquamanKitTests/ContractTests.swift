import XCTest

@testable import AquamanKit

/// The app reads what the commands print: the files are written from real output, and the engine's tests hold its output to them.
final class ContractTests: XCTestCase {
  private func answer<T: Decodable>(_ type: T.Type, _ name: String) async throws -> T {
    let script = Script()
    let text = try String(
      contentsOf: Script.fixtures.appendingPathComponent("\(name).json"), encoding: .utf8)
    // The pretend command adds it where a test leaves it out, so here it has to be in the file.
    XCTAssertTrue(text.contains(#""v":"#), name)
    script.answers["x"] = (0, text)
    return try await script.ask(type, ["x"])
  }

  func testEveryAnswerIsRead() async throws {
    let scan = try await answer(ScanReply.self, "scan")
    XCTAssertEqual(scan.keys.first { $0.action == "move" }?.target?.service, "openai")
    XCTAssertEqual(
      scan.keys.first { $0.action == "host" }.flatMap(Store.hostArguments), ["move", "hermes"])
    let keys = try await answer(KeysReply.self, "keys")
    XCTAssertEqual(keys.keys.map(\.state), ["ok"])
    XCTAssertTrue(keys.daemon.running)
    XCTAssertEqual(keys.vaults.filter(\.used).map(\.name), ["encrypted-file"])
    let moved = try await answer(Outcome.self, "move")
    let back = try await answer(Outcome.self, "restore")
    let off = try await answer(Outcome.self, "agents-off")
    XCTAssertEqual([moved, back, off].map(\.status), ["moved", "restored", "off"])
    XCTAssertEqual(moved.results?.map(\.status), ["moved"])
    let agents = try await answer(AgentsReply.self, "agents")
    XCTAssertEqual(
      agents.agents.filter(\.isHere).map(\.name), ["openclaw", "hermes", "claude-code"])
    XCTAssertEqual(agents.agents.map { $0.wrote?.count }, [1, 1, 1, nil, nil, nil, nil])
    let log = try await answer(ActivityReply.self, "activity")
    XCTAssertEqual(log.entries.map(wentTo), ["Not sent", "–", "api.anthropic.com"])
    let vault = try await answer(VaultReply.self, "vault")
    XCTAssertEqual(vault.held.map(\.vault), ["encrypted-file", "bitwarden"])
    let added = try await answer(Outcome.self, "vault-add")
    XCTAssertEqual([added.found, added.left], [1, 0])
    let places = try await answer(PlacesReply.self, "vault-places")
    XCTAssertEqual(places.folders?.map(\.name), ["aquaman", "Work"])
    XCTAssertEqual([places.word, places.folders?.first { $0.now }?.id], ["folder", "h0"])
    let placed = try await answer(Outcome.self, "vault-place")
    XCTAssertEqual([placed.status, placed.folder], ["placed", "Work"])
    XCTAssertEqual(placed.results?.map(\.status), ["moved"])
    let one = try await answer(Outcome.self, "vault-move")
    XCTAssertEqual([one.status, one.folder], ["moved", "aquaman"])
    let plan = try await answer(ConnectPlan.self, "connect-preview")
    XCTAssertEqual([plan.status, plan.agent], ["preview", "openclaw"])
    XCTAssertEqual([plan.changes?.count, plan.pluginMay?.count, plan.after?.count], [3, 4, 1])
    let connected = try await answer(Outcome.self, "connect")
    XCTAssertEqual(connected.status, "connected")
    let on = try await answer(Outcome.self, "start")
    let end = try await answer(Outcome.self, "stop")
    XCTAssertEqual([on.ok, end.ok], [true, true])
    let whole = try await answer(VerifyReply.self, "verify")
    XCTAssertTrue(whole.valid)
    let doctor = try await answer(CheckReply.self, "doctor")
    XCTAssertFalse(doctor.checks.isEmpty)
  }
}
