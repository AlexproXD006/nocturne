import XCTest

/// Uses the app as a person would and tells sim.py how it went (the names of the checks are the ones there).
/// What happens inside the page comes from probe.js, through sim.py.
@MainActor
final class SimTests: XCTestCase {
    private let app = XCUIApplication(bundleIdentifier: setting("APP_ID"))
    private var page: XCUIElement { app.webViews.firstMatch }

    func testApp() {
        continueAfterFailure = true
        app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        guard signIn() else { return }
        checkZoom()
        checkBar()
        checkSides()
        checkMenu()
        if checkTap() {
            checkPlayer()
            checkLocked()
        }
    }

    // MARK: - Checks

    private func signIn() -> Bool {
        let server = page.textFields["Server"]
        guard server.waitForExistence(timeout: 90) else {
            return check("sign-in", false, "the form never came up")
        }
        picture("1-form")
        type(setting("SERVER"), into: server)
        type(setting("USERNAME"), into: page.textFields["Username"])
        type(setting("PASSWORD"), into: page.secureTextFields["Password"])
        picture("2-filled")
        let send = page.buttons["Sign in"]
        if send.isHittable {
            send.tap()
        } else {
            app.typeText("\n") // the keyboard covers it
        }
        let state = wait(60) { $0.signedIn }
        picture("3-signed-in")
        return check("sign-in", state != nil, state.map { "the page says «\($0.heading)»" } ?? "still in the form after 60 s: \(Probe.state()?.form ?? "the page says nothing")")
    }

    private func checkZoom() {
        pause(2) // the keyboard goes away
        guard let state = Probe.state() else {
            check("zoom", false, "the page says nothing")
            return
        }
        let screen = app.windows.firstMatch.frame.width
        let still = abs(state.scale - 1) < 0.01 && abs(state.left) < 1 && abs(state.top) < 1 && abs(state.width - screen) < 1
        picture("4-after-signing-in")
        check("zoom", still, "scale \(state.scale), moved \(state.left), \(state.top), width \(state.width) of \(screen)")
    }

    private func checkBar() {
        let bar = app.tabBars.firstMatch
        guard bar.waitForExistence(timeout: 20) else {
            Probe.keep(app.debugDescription, as: "elements")
            check("bar", false, "no native tab bar; the page \(Probe.state()?.nativeBars == true ? "expects it" : "draws its own")")
            return
        }
        let before = Probe.state()?.heading ?? ""
        bar.buttons["Library"].tap()
        let state = wait(15) { $0.heading == "Library" }
        picture("5-library")
        let height = Probe.state()?.barsHeight ?? 0
        check("bar", state != nil && height >= 49, "from «\(before)» to «\(Probe.state()?.heading ?? "")»; tabs \(bar.frame), \(height) points kept free")
    }

    /// The bar is as wide as the screen, but what is seen of it is not: beside it, the page is what is touched.
    private func checkSides() {
        let bar = app.tabBars.firstMatch
        guard bar.exists else {
            check("sides", false, "no native tab bar")
            return
        }
        let buttons = bar.buttons.allElementsBoundByIndex.map(\.frame)
        guard let row = buttons.first else {
            check("sides", false, "a tab bar without tabs")
            return
        }
        let screen = app.windows.firstMatch.frame
        var lost: [String] = []
        for x in [screen.minX + 6, screen.maxX - 6] {
            let count = Probe.state()?.touch.count ?? 0
            touch(CGPoint(x: x, y: row.midY))
            if wait(5, until: { $0.touch.count > count }) == nil { lost.append("x \(Int(x))") }
        }
        check("sides", lost.isEmpty, (lost.isEmpty ? "both got through" : "lost at " + lost.joined(separator: " and ")) + ", y \(Int(row.midY)); tabs from \(buttons.map(\.minX).min() ?? 0) to \(buttons.map(\.maxX).max() ?? 0)")
    }

    private func checkMenu() {
        let more = page.buttons["More options for Tone One"]
        guard more.waitForExistence(timeout: 20) else {
            check("menu", false, "the song is not in the list")
            return
        }
        touch(more)
        let option = page.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "Add to playlist")).firstMatch
        guard option.waitForExistence(timeout: 10) else {
            check("menu", false, "the menu did not open")
            return
        }
        picture("6-menu")
        touch(option)
        let played = wait(5) { $0.time > 0 }
        picture("7-after-menu")
        check("menu", played == nil, played.map { "«\($0.title)» started to play" } ?? "nothing plays 5 s later")
        checkDialog()
    }

    /// The option of before opened one, with a field to search. The keyboard only comes up when the field is touched.
    private func checkDialog() {
        let field = page.descendants(matching: .any).matching(NSPredicate(format: "label == %@ OR placeholderValue == %@", "Search your playlists", "Search your playlists")).firstMatch
        let close = page.buttons["Close dialog"]
        guard field.waitForExistence(timeout: 5), close.exists else {
            Probe.keep(app.debugDescription, as: "elements-dialog")
            check("dialog", false, "it did not open, or has no way out; dialog «\(Probe.state()?.dialog ?? "")»")
            return
        }
        let quiet = !app.keyboards.firstMatch.exists
        touch(field)
        let keyboard = app.keyboards.firstMatch
        let came = keyboard.waitForExistence(timeout: 10)
        pause(1.5)
        picture("7-dialog-keyboard")
        let end = field.frame.maxY
        let top = came ? keyboard.frame.minY : 0
        let above = !came || end <= top + 1
        let onScreen = close.frame.minY >= 0
        let moved = Probe.state()?.top ?? -1
        touch(close)
        let closed = wait(8) { $0.dialog.isEmpty } != nil
        pause(1)
        check("dialog", quiet && above && onScreen && closed, "keyboard \(quiet ? "waited" : "came by itself"), \(came ? "from \(top)" : "never seen"); field to \(end), page moved \(moved), \(closed ? "closed" : "still open")")
    }

    private func checkTap() -> Bool {
        guard let song = wait(20, until: { $0.songs.contains { $0.title == "Tone Two" } })?.songs.first(where: { $0.title == "Tone Two" }) else {
            let state = Probe.state()
            return check("tap", false, "the song is not in the list; page «\(state?.heading ?? "")», dialog «\(state?.dialog ?? "")», songs \(state?.songs.map(\.title) ?? [])")
        }
        // The page says where it is. What the system sees of the page goes into the result: VoiceOver reads the same.
        let seen = page.buttons["More options for Tone Two"].exists
        if !seen { Probe.keep(app.debugDescription, as: "elements-list") }
        let before = Probe.state()?.touch.count ?? 0
        touch(CGPoint(x: song.x, y: song.y))
        let state = wait(20) { $0.title == "Tone Two" && $0.time > 1 }
        picture("8-playing")
        let taps = (Probe.state()?.touch.count ?? 0) - before
        return check("tap", state != nil && taps == 1, state.map { "«\($0.title)» at \($0.time) s, \(taps) tap; the system \(seen ? "sees" : "does NOT see") its row" } ?? "not playing 20 s later, \(taps) tap; now: \(Probe.state().map { "«\($0.title)» at \($0.time) s" } ?? "nothing")")
    }

    private func checkPlayer() {
        let pause = app.buttons["Pause"].firstMatch
        let there = pause.waitForExistence(timeout: 10)
        let above = there && pause.frame.maxY <= app.tabBars.firstMatch.frame.minY + 1
        check("player", above, there ? "its pause button is at \(pause.frame)" : "no pause button")
    }

    private func checkLocked() {
        let lock = NSSelectorFromString("pressLockButton") // XCTest has it, but not in its public headers
        guard XCUIDevice.shared.responds(to: lock) else {
            check("locked", false, "this Xcode has no way to lock the screen")
            return
        }
        XCUIDevice.shared.perform(lock)
        guard app.wait(for: .runningBackground, timeout: 10), let start = Probe.state() else {
            check("locked", false, "the screen did not lock")
            return
        }
        let clock = Date()
        pause(2)
        picture("9-locked")
        pause(15)
        let inside = Probe.state()
        // Back in the app, whether or not the page could speak meanwhile.
        XCUIDevice.shared.press(.home)
        app.activate()
        _ = app.wait(for: .runningForeground, timeout: 15)
        let end = wait(15) { !$0.hidden && $0.age < 2 }
        let passed = Date().timeIntervalSince(clock)
        picture("10-unlocked")
        let went = (end?.time ?? -1) - start.time
        // Some room for waking up; a song that stopped would be the 15 s behind.
        check("locked", end?.title == start.title && went > passed - 8, "the song went on \(rounded(went)) s in \(rounded(passed)) s; last word while locked: \(inside.map { "\(rounded($0.time)) s, \(rounded($0.age)) s before" } ?? "none")")
    }

    // MARK: - Hands

    private func type(_ text: String, into field: XCUIElement) {
        field.tap()
        _ = app.keyboards.firstMatch.waitForExistence(timeout: 10)
        field.typeText(text)
    }

    private func touch(_ element: XCUIElement) {
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }

    private func touch(_ point: CGPoint) {
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: point.x, dy: point.y)).tap()
    }

    // MARK: - Eyes

    /// The first state that is as asked, or nil when the time is over.
    private func wait(_ seconds: TimeInterval, until good: (Probe.State) -> Bool) -> Probe.State? {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            if let state = Probe.state(), state.age < 3, good(state) { return state }
            pause(0.3)
        }
        return nil
    }

    private func pause(_ seconds: TimeInterval) {
        RunLoop.current.run(until: Date().addingTimeInterval(seconds))
    }

    private func picture(_ name: String) {
        Probe.send("/picture?name=\(name)", XCUIScreen.main.screenshot().pngRepresentation)
    }

    @discardableResult
    private func check(_ name: String, _ ok: Bool, _ detail: String) -> Bool {
        Probe.send("/check?name=\(name)&ok=\(ok ? 1 : 0)", Data(detail.utf8))
        if !ok { XCTFail("\(name): \(detail)") }
        return ok
    }

    private func rounded(_ number: Double) -> Double {
        (number * 10).rounded() / 10
    }
}

/// Set as TEST_RUNNER_<name> for xcodebuild.
private func setting(_ name: String) -> String {
    guard let value = ProcessInfo.processInfo.environment[name], !value.isEmpty else { fatalError("\(name) is not set") }
    return value
}
