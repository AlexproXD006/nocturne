import UIKit
import Capacitor

/// The page, with the plugins that live in the app: Capacitor only finds by itself those of npm packages.
class NocturneViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(NocturneSharePlugin())
        bridge?.registerPluginInstance(NocturneGlassPlugin())
    }
}

/// App-local Capacitor plugin `NocturneGlass` (JS: platform/nativeGlass.ts): the tab bar and the small player made of
/// the system's own Liquid Glass (iOS 26 and later), over the page. The page says what they show and draws the rest.
@objc(NocturneGlassPlugin)
public class NocturneGlassPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NocturneGlassPlugin"
    public let jsName = "NocturneGlass"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "available", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "update", returnType: CAPPluginReturnPromise)
    ]

    private var bars: UIView?

    /// The first thing a page asks. One that has just been loaded again starts without bars: its sign-in page has none.
    @objc func available(_ call: CAPPluginCall) {
        if #available(iOS 26.0, *) {
            DispatchQueue.main.async { [weak self] in (self?.bars as? GlassBars)?.startOver() }
            call.resolve(["available": true])
        } else {
            call.resolve(["available": false])
        }
    }

    /// `{ visible, dark, accent: [r, g, b], tabs: [{ label, symbol, badge }], selected, player: { … } | null }`
    @objc func update(_ call: CAPPluginCall) {
        guard #available(iOS 26.0, *) else {
            call.unavailable()
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self = self, let page = self.bridge?.viewController?.view else {
                call.reject("no page")
                return
            }
            let glass = (self.bars as? GlassBars) ?? self.makeBars(over: page)
            glass.show(call)
            call.resolve()
        }
    }

    @available(iOS 26.0, *)
    @MainActor
    private func makeBars(over page: UIView) -> GlassBars {
        let glass = GlassBars(frame: .zero)
        glass.send = { [weak self] event, data in self?.notifyListeners(event, data: data) }
        glass.translatesAutoresizingMaskIntoConstraints = false
        page.addSubview(glass)
        NSLayoutConstraint.activate([
            glass.leadingAnchor.constraint(equalTo: page.leadingAnchor),
            glass.trailingAnchor.constraint(equalTo: page.trailingAnchor),
            glass.bottomAnchor.constraint(equalTo: page.bottomAnchor)
        ] + glass.tabHeight(over: page.safeAreaLayoutGuide))
        bars = glass
        return glass
    }
}

/// Small player above, tabs below. Touches between them go through to the page.
@available(iOS 26.0, *)
final class GlassBars: UIView, UITabBarDelegate {
    var send: ((String, [String: Any]) -> Void)?

    private let tabs = UITabBar()
    private let player = UIVisualEffectView(effect: nil)
    private let cover = UIImageView()
    private let title = UILabel()
    private let subtitle = UILabel()
    private let toggle = UIButton(type: .system)
    private let skip = UIButton(type: .system)
    private var shownTabs: [String] = []
    private var coverAddress: String?
    private var coverTask: URLSessionDataTask?
    private var names: UIView?
    private var sentHeight: CGFloat = -1
    private var playerOnTop: NSLayoutConstraint!
    private var tabsOnTop: NSLayoutConstraint!

    override init(frame: CGRect) {
        super.init(frame: frame)
        let material = UIGlassEffect(style: .regular)
        material.isInteractive = true
        player.effect = material
        player.cornerConfiguration = .capsule()
        tabs.delegate = self

        cover.contentMode = .scaleAspectFill
        cover.clipsToBounds = true
        cover.layer.cornerRadius = 8
        cover.tintColor = .secondaryLabel
        cover.backgroundColor = .tertiarySystemFill
        title.font = .systemFont(ofSize: 15, weight: .semibold)
        subtitle.font = .systemFont(ofSize: 13)
        subtitle.textColor = .secondaryLabel
        let names = UIStackView(arrangedSubviews: [title, subtitle])
        names.axis = .vertical
        names.spacing = 1
        names.isAccessibilityElement = true
        names.accessibilityTraits = .button
        for button in [toggle, skip] {
            button.tintColor = .label
            button.setPreferredSymbolConfiguration(UIImage.SymbolConfiguration(pointSize: 19, weight: .semibold), forImageIn: .normal)
            button.widthAnchor.constraint(equalToConstant: 44).isActive = true
            button.heightAnchor.constraint(equalToConstant: 44).isActive = true
        }
        skip.setImage(UIImage(systemName: "forward.fill"), for: .normal)
        toggle.addAction(UIAction { [weak self] _ in self?.send?("player", ["action": "toggle"]) }, for: .touchUpInside)
        skip.addAction(UIAction { [weak self] _ in self?.send?("player", ["action": "next"]) }, for: .touchUpInside)

        let line = UIStackView(arrangedSubviews: [cover, names, toggle, skip])
        line.alignment = .center
        line.spacing = 10
        line.setCustomSpacing(0, after: toggle)
        line.translatesAutoresizingMaskIntoConstraints = false
        player.contentView.addSubview(line)
        player.contentView.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(openPlayer)))
        self.names = names

        for view in [player, tabs] as [UIView] {
            view.translatesAutoresizingMaskIntoConstraints = false
            addSubview(view)
        }
        playerOnTop = player.topAnchor.constraint(equalTo: topAnchor)
        tabsOnTop = tabs.topAnchor.constraint(equalTo: topAnchor)
        NSLayoutConstraint.activate([
            tabs.leadingAnchor.constraint(equalTo: leadingAnchor),
            tabs.trailingAnchor.constraint(equalTo: trailingAnchor),
            tabs.bottomAnchor.constraint(equalTo: bottomAnchor),
            player.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 21),
            player.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -21),
            player.bottomAnchor.constraint(equalTo: tabs.topAnchor, constant: -8),
            player.heightAnchor.constraint(equalToConstant: 56),
            cover.widthAnchor.constraint(equalToConstant: 40),
            cover.heightAnchor.constraint(equalToConstant: 40),
            line.leadingAnchor.constraint(equalTo: player.contentView.leadingAnchor, constant: 16),
            line.trailingAnchor.constraint(equalTo: player.contentView.trailingAnchor, constant: -8),
            line.centerYAnchor.constraint(equalTo: player.contentView.centerYAnchor)
        ])
        player.isHidden = true
        tabsOnTop.isActive = true
    }

    required init?(coder: NSCoder) {
        fatalError("made in code")
    }

    /// A tab bar outside a UITabBarController may not count the safe area in its own height, and its buttons end up
    /// under the home indicator: never less than the 49 points of a tab bar above it, more if the system asks for it.
    func tabHeight(over safeArea: UILayoutGuide) -> [NSLayoutConstraint] {
        let least = tabs.topAnchor.constraint(lessThanOrEqualTo: safeArea.bottomAnchor, constant: -49)
        let usual = tabs.topAnchor.constraint(equalTo: safeArea.bottomAnchor, constant: -49)
        usual.priority = UILayoutPriority(1)
        return [least, usual]
    }

    override func safeAreaInsetsDidChange() {
        super.safeAreaInsetsDidChange()
        tabs.invalidateIntrinsicContentSize()
    }

    /// The page is new: nothing to show yet, and it does not know how tall the bars are.
    func startOver() {
        isHidden = true
        sentHeight = -1
    }

    func show(_ call: CAPPluginCall) {
        isHidden = !(call.getBool("visible") ?? false)
        overrideUserInterfaceStyle = (call.getBool("dark") ?? true) ? .dark : .light
        let rgb = (call.getArray("accent") ?? []).compactMap { $0 as? NSNumber }
        if rgb.count == 3 {
            tabs.tintColor = UIColor(red: rgb[0].doubleValue / 255, green: rgb[1].doubleValue / 255, blue: rgb[2].doubleValue / 255, alpha: 1)
        }
        showTabs((call.getArray("tabs") ?? []).compactMap { $0 as? JSObject }, selected: call.getInt("selected") ?? -1)
        showPlayer(call.getObject("player"))
        setNeedsLayout()
    }

    private func showTabs(_ list: [JSObject], selected: Int) {
        let labels = list.map { ($0["label"] as? String) ?? "" }
        if labels != shownTabs {
            shownTabs = labels
            tabs.items = list.enumerated().map { index, tab in
                UITabBarItem(title: labels[index], image: UIImage(systemName: (tab["symbol"] as? String) ?? "circle"), tag: index)
            }
        }
        let items = tabs.items ?? []
        for (index, tab) in list.enumerated() where index < items.count {
            let badge = (tab["badge"] as? NSNumber)?.intValue ?? 0
            items[index].badgeValue = badge > 0 ? String(badge) : nil
        }
        tabs.selectedItem = items.indices.contains(selected) ? items[selected] : nil
    }

    private func showPlayer(_ song: JSObject?) {
        let hidden = song == nil
        player.isHidden = hidden
        // One at a time: both active would fight over the height.
        if hidden {
            playerOnTop.isActive = false
            tabsOnTop.isActive = true
        } else {
            tabsOnTop.isActive = false
            playerOnTop.isActive = true
        }
        guard let song = song else { return }
        title.text = song["title"] as? String
        subtitle.text = song["subtitle"] as? String
        names?.accessibilityLabel = [title.text, subtitle.text].compactMap { $0 }.joined(separator: ", ")
        let playing = (song["playing"] as? Bool) ?? false
        toggle.setImage(UIImage(systemName: playing ? "pause.fill" : "play.fill"), for: .normal)
        toggle.accessibilityLabel = song["toggleLabel"] as? String
        skip.accessibilityLabel = song["nextLabel"] as? String
        showCover(song["cover"] as? String)
    }

    private func showCover(_ address: String?) {
        if address == coverAddress && address != nil { return }
        coverAddress = address
        coverTask?.cancel()
        cover.contentMode = .center
        cover.image = UIImage(systemName: "music.note")
        guard let address = address, let url = URL(string: address), url.scheme == "https" || url.scheme == "http" else { return }
        coverTask = URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            let image = data.flatMap { UIImage(data: $0) }
            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.coverAddress == address else { return }
                guard let image = image else {
                    // Asked for again the next time the page says something.
                    self.coverAddress = nil
                    return
                }
                self.cover.contentMode = .scaleAspectFill
                self.cover.image = image
            }
        }
        coverTask?.resume()
    }

    @objc private func openPlayer() {
        send?("player", ["action": "open"])
    }

    func tabBar(_ tabBar: UITabBar, didSelect item: UITabBarItem) {
        send?("tab", ["index": item.tag])
    }

    /// The page leaves this much free at its end.
    override func layoutSubviews() {
        super.layoutSubviews()
        guard !isHidden, bounds.height > 0, bounds.height != sentHeight else { return }
        sentHeight = bounds.height
        send?("height", ["height": Double(bounds.height)])
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        let hit = super.hitTest(point, with: event)
        return hit === self ? nil : hit
    }
}
