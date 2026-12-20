import UIKit
import AVFoundation
import AVKit
import Capacitor
import GoogleCast
import MobileVLCKit

// Ingebouwde VLC-speler (zoals in UHF): speelt ook .mkv/.avi, HEVC-zenders en streams met een verkeerd label af,
// die Apple's eigen speler weigert. Schermvullend en liggend, met eigen bediening.
// Vanuit de app: VLCPlayer.play({ url, title, start }) en de meldingen "exit"/"ended" met { currentTime }.
@objc(VLCPlayerPlugin)
public class VLCPlayerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "VLCPlayerPlugin"
    public let jsName = "VLCPlayer"
    override public func load() { SelfTest.startIfWanted { [weak self] in self?.bridge?.viewController } }
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "play", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTabBar", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "switchTo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "subtitlePref", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSubs", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSegments", returnType: CAPPluginReturnPromise),
    ]

    // Precieze tijden van recap, intro en aftiteling voor de aflevering die nu start (TheIntroDB + IntroDB)
    @objc func setSegments(_ call: CAPPluginCall) {
        let run = call.getInt("run") ?? 0
        func range(_ k: String) -> (Double, Double)? {
            guard let a = call.getArray(k) as? [Any], a.count == 2, let s = (a[0] as? NSNumber)?.doubleValue, let e = (a[1] as? NSNumber)?.doubleValue else { return nil }
            return (s, e)
        }
        let segs = Segments(recap: range("recap"), intro: range("intro"), credits: (call.getValue("credits") as? NSNumber)?.doubleValue, post: call.getBool("post") ?? false)
        DispatchQueue.main.async {
            VLCPlayerViewController.lastSegs = (run, segs)
            if let vc = VLCPlayerViewController.current, vc.playRun == run { vc.setSegments(segs) }
            call.resolve()
        }
    }

    // Ondertitels van internet voor de film die nu start (komt vlak na het starten binnen)
    @objc func setSubs(_ call: CAPPluginCall) {
        let run = call.getInt("run") ?? 0
        var subs: [String: URL] = [:]
        for lang in ["nl", "en"] { if let s = call.getString(lang), let u = URL(string: s) { subs[lang] = u } }
        DispatchQueue.main.async {
            VLCPlayerViewController.lastSubs = (run, subs)
            if let vc = VLCPlayerViewController.current, vc.playRun == run { vc.setExternal(subs) }
            call.resolve()
        }
    }

    // Staat ondertiteling uit? De app kiest dan VLC, want Apple's speler zet ondertiteling soms zelf aan
    @objc func subtitlePref(_ call: CAPPluginCall) {
        call.resolve(["value": UserDefaults.standard.string(forKey: "tvSubtitleLanguage") ?? "nl"])
    }

    // Zappen: andere zender in de speler die al open is
    @objc func switchTo(_ call: CAPPluginCall) {
        guard let s = call.getString("url"), let url = URL(string: s) else { call.reject("Geen geldig adres"); return }
        let title = call.getString("title") ?? ""
        DispatchQueue.main.async {
            VLCPlayerViewController.current?.switchTo(url: url, title: title)
            call.resolve()
        }
    }

    // Waar de tabbladen onderin staan (in punten), voor de laag die tikken tijdens het doorrollen opvangt
    @objc func setTabBar(_ call: CAPPluginCall) {
        let top = call.getDouble("top") ?? .greatestFiniteMagnitude
        let tabs = (call.getArray("tabs", JSObject.self) ?? []).compactMap { t -> (x: CGFloat, w: CGFloat, tab: String)? in
            guard let x = (t["x"] as? NSNumber)?.doubleValue, let w = (t["w"] as? NSNumber)?.doubleValue, let tab = t["tab"] as? String else { return nil }
            return (CGFloat(x), CGFloat(w), tab)
        }
        DispatchQueue.main.async {
            TabTapOverlay.shared?.top = CGFloat(top)
            TabTapOverlay.shared?.tabs = tabs
            call.resolve()
        }
    }

    @objc func play(_ call: CAPPluginCall) {
        guard let s = call.getString("url"), let url = URL(string: s) else { call.reject("Geen geldig adres"); return }
        let title = call.getString("title") ?? ""
        let start = call.getDouble("start") ?? 0
        let live = call.getBool("live") ?? false
        let series = call.getBool("series") ?? false
        let nextTitle = call.getString("nextTitle") ?? ""
        let castFirst = call.getBool("castFirst") ?? false
        let run = call.getInt("run") ?? 0
        let duration = call.getDouble("duration") ?? 0
        DispatchQueue.main.async {
            let vc = VLCPlayerViewController(url: url, title: title, start: start, live: live)
            vc.knownDuration = duration
            vc.series = series
            vc.nextTitle = nextTitle
            vc.castFirst = castFirst
            // user = zelf op het kruisje getikt (dan nooit een andere bron proberen), anders kapot/geen beeld
            vc.onExit = { [weak self] seconds, ended, length, user in
                self?.notifyListeners(ended ? "ended" : "exit", data: ["currentTime": seconds, "duration": length, "user": user])
            }
            // Elke 10 seconden doorgeven waar je bent: zo blijft "verder kijken" kloppen, ook als de app wordt afgesloten
            vc.onProgress = { [weak self] seconds, length in
                self?.notifyListeners("progress", data: ["currentTime": seconds, "duration": length])
            }
            // AirPlay gekozen: VLC kan geen beeld naar de tv sturen, dus de app gaat verder in Apple's speler (die dat wel kan)
            vc.onAirPlay = { [weak self] seconds in
                self?.notifyListeners("airplay", data: ["currentTime": seconds])
            }
            // Beeld-in-beeld: VLC kan dat niet, Apple's speler wel; de app gaat daar op dezelfde plek verder
            vc.onPip = { [weak self] seconds in
                self?.notifyListeners("pip", data: ["currentTime": seconds])
            }
            vc.onZap = { [weak self] dir in self?.notifyListeners("zap", data: ["dir": dir]) }
            vc.onReload = { [weak self] seconds in self?.notifyListeners("reload", data: ["currentTime": seconds]) }
            vc.playRun = run
            if let l = VLCPlayerViewController.lastSubs, l.run == run, run > 0 { vc.setExternal(l.subs) }
            if let l = VLCPlayerViewController.lastSegs, l.run == run, run > 0 { vc.setSegments(l.segs) }
            VLCPlayerViewController.current = vc
            vc.modalPresentationStyle = .fullScreen
            self.bridge?.viewController?.present(vc, animated: true)
            call.resolve()
        }
    }
}

final class VLCPlayerViewController: UIViewController, VLCMediaPlayerDelegate, UIGestureRecognizerDelegate, GCKSessionManagerListener {
    var onExit: ((Double, Bool, Double, Bool) -> Void)?
    var onProgress: ((Double, Double) -> Void)?
    // Series: "Intro overslaan" in het begin, en aan het eind "Volgende aflevering" met aftellen
    var series = false
    var nextTitle = ""
    var castFirst = false // "Op tv" gekozen: meteen de Chromecast-keuze tonen
    private let introButton = UIButton(type: .system)
    private let nextButton = UIButton(type: .system)
    // Stukken om over te slaan (recap/intro), elk 10 s (speeltijd) een knop; aftiteling = 10 s aftellen
    private struct SkipWin { let s: Double; let e: Double; let label: String; var at: Double? = nil; var done = false }
    private var skipWins: [SkipWin] = []
    private var shownWin: Int?
    private var credits: Double?
    private var autoNexted = false
    func setSegments(_ g: Segments) {
        var w: [SkipWin] = []
        if let r = g.recap, let i = g.intro, i.0 >= r.0, i.0 - r.1 <= 8 { w.append(SkipWin(s: r.0, e: i.1, label: "Intro overslaan")) }
        else {
            if let r = g.recap { w.append(SkipWin(s: r.0, e: r.1, label: "Recap overslaan")) }
            if let i = g.intro { w.append(SkipWin(s: i.0, e: i.1, label: "Intro overslaan")) }
        }
        skipWins = w
        credits = g.post ? nil : g.credits
    }
    private var nextCancelled = false
    var onAirPlay: ((Double) -> Void)?
    var onPip: ((Double) -> Void)?
    var onZap: ((Int) -> Void)?       // -1 = vorige zender, 1 = volgende
    var onReload: ((Double) -> Void)? // opnieuw openen op deze plek (bijv. na andere ondertitelgrootte)
    static weak var current: VLCPlayerViewController?
    static var lastSubs: (run: Int, subs: [String: URL])?
    static var lastSegs: (run: Int, segs: Segments)?
    var playRun = 0

    // ---- Ondertitels van internet: alleen als de film zelf geen ondertitel in die taal heeft ----
    private var external: [String: URL] = [:]
    private var externalIdx: [String: Int32] = [:]
    private var externalLoading = Set<String>()
    private var tempFiles: [URL] = []   // opgeschoonde ondertitels: weg bij sluiten
    func setExternal(_ subs: [String: URL]) {
        external = subs
        if player.time.intValue > 800 { applySubtitles() }
    }
    private func subIndexes() -> [Int32] { ((player.videoSubTitlesIndexes as? [NSNumber]) ?? []).map { $0.int32Value } }
    // Toevoegen aan VLC; welk nummer de nieuwe ondertitel krijgt, zien we pas even later
    private func loadExternal(_ lang: String) {
        guard let src = external[lang], externalIdx[lang] == nil, !externalLoading.contains(lang) else { return }
        externalLoading.insert(lang)
        let media = player.media
        URLSession.shared.dataTask(with: src) { [weak self] data, _, _ in
            var u = src
            if let d = data, let text = String(data: d, encoding: .utf8) ?? String(data: d, encoding: .windowsCP1252), text.contains("-->") {
                let vtt = text.hasPrefix("WEBVTT") || text.hasPrefix("\u{FEFF}WEBVTT")
                let f = URL(fileURLWithPath: NSTemporaryDirectory() + "tv-sub-\(lang)-\(UUID().uuidString).\(vtt ? "vtt" : "srt")")
                if (try? Self.cleanSubs(text).write(to: f, atomically: true, encoding: .utf8)) != nil { u = f }
            }
            let file = u
            DispatchQueue.main.async {
                guard let self = self else { return }
                if file.isFileURL { self.tempFiles.append(file) }
                // Intussen gesloten of naar iets anders gegaan? Dan niet aan het nieuwe beeld hangen
                guard !self.finished, self.player.media === media else { self.externalLoading.remove(lang); return }
                self.attachExternal(file, lang)
            }
        }.resume()
    }
    // Plaatsingscodes en lettertype-tags eruit, zodat elke regel gewoon midden onderin staat (cursief blijft)
    static func cleanSubs(_ s: String) -> String {
        var t = s.replacingOccurrences(of: "\r\n?", with: "\n", options: .regularExpression)
        t = t.replacingOccurrences(of: "\\\\(an?\\d+|pos\\([^)\\n]*\\)|move\\([^)\\n]*\\)|org\\([^)\\n]*\\))", with: "", options: .regularExpression)
        t = t.replacingOccurrences(of: "{}", with: "")
        t = t.replacingOccurrences(of: "</?font[^>]*>", with: "", options: [.regularExpression, .caseInsensitive])
        // WebVTT-instellingen achter de tijd (align:, position:, line:) en SRT-coördinaten (X1:...)
        t = t.replacingOccurrences(of: "(?m)^([ \\t]*[\\d:.,]+[ \\t]*-->[ \\t]*[\\d:.,]+)[ \\t][^\\n]*", with: "$1", options: .regularExpression)
        return t
    }
    private func attachExternal(_ u: URL, _ lang: String) {
        let before = Set(subIndexes())
        _ = player.addPlaybackSlave(u, type: .subtitle, enforce: true)
        for t in [0.4, 1.0, 2.0, 3.5, 6.0, 10.0] {
            DispatchQueue.main.asyncAfter(deadline: .now() + t) { [weak self] in
                guard let self = self, !self.finished, self.externalIdx[lang] == nil else { return }
                let now = self.subIndexes()
                guard let idx = now.first(where: { $0 >= 0 && !before.contains($0) && !self.externalIdx.values.contains($0) }) else {
                    if t >= 10 { self.externalLoading.remove(lang) }
                    return
                }
                self.externalIdx[lang] = idx
                self.externalLoading.remove(lang)
                self.subsSeen = now.count
                let pref = UserDefaults.standard.string(forKey: Self.prefKey) ?? "nl"
                if pref == lang { self.player.currentVideoSubTitleIndex = idx }
                else if pref == "off" { self.player.currentVideoSubTitleIndex = -1 }
                self.buildSubtitleMenu(self.subtitleChoices())
            }
        }
    }
    private let titleLabel = UILabel()
    private let settingsButton = UIButton(type: .system)
    private var sleepTimer: Timer?
    private var sleepUntil: Date?

    // ---- Instellingen: slaaptimer en ondertitelgrootte ----
    private func buildSettingsMenu() {
        guard #available(iOS 14.0, *) else { return }
        let left = sleepUntil.map { max(0, Int($0.timeIntervalSinceNow / 60)) }
        let sleep = UIMenu(title: left != nil ? "Slaaptimer (nog \(left!) min)" : "Slaaptimer", image: UIImage(systemName: "moon"), children:
            [("Uit", 0), ("15 minuten", 15), ("30 minuten", 30), ("60 minuten", 60), ("90 minuten", 90)].map { (name, min) in
                UIAction(title: name, state: (min == 0 && sleepUntil == nil) ? .on : .off) { [weak self] _ in self?.setSleep(minutes: min) }
            })
        let cur = UserDefaults.standard.string(forKey: Self.subSizeKey) ?? "normal"
        let size = UIMenu(title: "Ondertitelgrootte", image: UIImage(systemName: "textformat.size"), children:
            [("Klein", "small"), ("Normaal", "normal"), ("Groot", "large")].map { (name, key) in
                UIAction(title: name, state: cur == key ? .on : .off) { [weak self] _ in self?.setSubSize(key) }
            })
        settingsButton.menu = UIMenu(title: "Instellingen", children: [sleep, size])
    }
    private func setSleep(minutes: Int) {
        sleepTimer?.invalidate(); sleepTimer = nil; sleepUntil = nil
        if minutes > 0 {
            sleepUntil = Date().addingTimeInterval(Double(minutes) * 60)
            sleepTimer = Timer.scheduledTimer(withTimeInterval: Double(minutes) * 60, repeats: false) { [weak self] _ in
                self?.finish(ended: false, user: true) // slaaptimer: stoppen (telt als zelf gesloten)
            }
            showHint("Slaaptimer: \(minutes) minuten")
        } else { showHint("Slaaptimer uit") }
        buildSettingsMenu()
    }
    private func setSubSize(_ key: String) {
        guard key != (UserDefaults.standard.string(forKey: Self.subSizeKey) ?? "normal") else { return }
        UserDefaults.standard.set(key, forKey: Self.subSizeKey)
        // De lettergrootte zit vast in de speler: opnieuw openen op dezelfde plek
        guard !finished else { return }
        finished = true
        let t = everPlayed ? seconds : start
        player.stop()
        closeQuickly { [weak self] in self?.onReload?(t) }
    }
    private func showHint(_ text: String) {
        hint.text = "  \(text)  "
        hint.layer.removeAllAnimations()
        hint.alpha = 1
        UIView.animate(withDuration: 0.4, delay: 1.5, options: []) { self.hint.alpha = 0 }
    }

    // ---- Zappen: naar links/rechts vegen tijdens live tv ----
    @objc private func swiped(_ g: UISwipeGestureRecognizer) {
        guard live, !casting else { return }
        onZap?(g.direction == .left ? 1 : -1)
    }
    // Andere zender in dezelfde speler (geen sluiten/openen, dus snel)
    func switchTo(url newURL: URL, title: String) {
        guard !finished else { return }
        titleLabel.text = title
        showHint(title)
        everPlayed = false; startChecked = false; gesturesChecked = false; subsApplied = false; lastBars = nil; audioChecked = false
        resetCrop()
        spinner.startAnimating()
        let media = VLCMedia(url: newURL)
        media.addOption(":network-caching=\(Self.liveCaching)")
        Self.audioOptions(media)
        media.addOption(":adaptive-logic=highest")
        player.media = media
        player.play()
        scheduleBarChecks()
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
            guard let self = self, !self.everPlayed, !self.finished, !self.casting else { return }
            self.showHint("Deze zender werkt nu niet")
        }
    }
    private let castLabel = UILabel()
    private var casting = false
    private let airplay = AVRoutePickerView()
    private let airplayButton = UIButton(type: .system)
    // Live iets meer voorraad (minder haperen bij een drukke aanbieder), films starten sneller
    static let liveCaching = 3000
    // Geluid: Dolby (AC-3/E-AC-3) zonder "nachtstand"-compressie, zodat het voller en levendiger klinkt
    static func audioOptions(_ m: VLCMedia) {
        m.addOption(":avcodec-options={drc_scale=0}")
        m.addOption(":no-a52-dynrng")
    }
    static let topIcon = UIImage.SymbolConfiguration(pointSize: 19, weight: .semibold)
    @objc private func airplayTapped() {
        // De knop van de systeemkiezer zelf aantikken (opent Apple's AirPlay-lijst)
        func find(_ v: UIView) -> UIButton? { if let b = v as? UIButton { return b }; for s in v.subviews { if let b = find(s) { return b } }; return nil }
        find(airplay)?.sendActions(for: .touchUpInside)
        scheduleHide()
    }
    private var lastProgress: Double = 0
    private var startChecked = false
    // Lengte: van VLC zelf; weet VLC het niet (sommige afspeellijsten), dan de lengte die de aanbieder opgeeft
    var knownDuration: Double = 0
    private var length: Double { let l = Double(player.media?.length.intValue ?? 0) / 1000; return l > 1 ? l : knownDuration }

    private let url: URL
    private let titleText: String
    private let start: Double
    // Ondertitels zoals Netflix/UHF: groot, wit en vet, met een stevige zwarte rand en schaduw (leesbaar op elk beeld),
    // geen balk erachter.
    // Beeld: hardware-decodering en het volledige deblocking-filter (scherper, geen blokjes).
    // Ondertitelgrootte (instellingen-knop): kleiner getal = grotere letters
    static let subSizeKey = "tvSubSize" // "small", "normal" (standaard) of "large"
    static var subSizeValue: Int { ["small": 16, "large": 10][UserDefaults.standard.string(forKey: subSizeKey) ?? ""] ?? 13 }
    private let player: VLCMediaPlayer = VLCMediaPlayer(options: [
        "--freetype-font=Helvetica Neue",
        "--freetype-rel-fontsize=\(VLCPlayerViewController.subSizeValue)",
        "--freetype-bold",
        "--freetype-color=16777215",
        "--freetype-opacity=255",
        "--freetype-outline-thickness=6",
        "--freetype-outline-color=0",
        "--freetype-outline-opacity=255",
        "--freetype-shadow-color=0",
        "--freetype-shadow-opacity=220",
        "--freetype-shadow-angle=-90",
        "--freetype-shadow-distance=0.05",
        "--freetype-background-opacity=0",
        "--sub-margin=12",
        "--no-snapshot-preview",
        "--no-osd",
        "--subsdec-align=0",
        "--no-sub-autodetect-file",
        "--avcodec-hw=any",
        "--avcodec-skiploopfilter=0",
        "--avcodec-skip-frame=0",
        "--avcodec-skip-idct=0",
        "--deinterlace=-1",
        "--deinterlace-mode=yadif2x",
    ])
    private let subsButton = UIButton(type: .system)
    private var subsApplied = false
    private var subsSeen = 0
    private let videoView = UIView()
    private let controls = UIView()
    private let playButton = UIButton(type: .system)
    private let slider = UISlider()
    private let scrubLabel = UILabel() // tijd boven je vinger tijdens het schuiven
    private let scrubImage = UIImageView() // voorbeeldbeeldje erboven
    private var thumbs: ScrubThumbs?
    private var thumbWant = -1
    private let timeLabel = UILabel()
    private let spinner = UIActivityIndicatorView(style: .large)
    private var hideTimer: Timer?
    private var seeking = false
    private var finished = false
    private var everPlayed = false

    // Live tv: geen tijdbalk of tijden (die sloegen nergens op, bijv. "0:50 / 0:59"), maar gewoon "LIVE"
    private let live: Bool
    init(url: URL, title: String, start: Double, live: Bool = false) {
        self.url = url
        self.titleText = title
        self.start = start
        self.live = live
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) wordt niet gebruikt") }

    override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .landscape }
    override var preferredInterfaceOrientationForPresentation: UIInterfaceOrientation { .landscapeRight }
    override var prefersStatusBarHidden: Bool { true }
    override var prefersHomeIndicatorAutoHidden: Bool { true }

    override func viewDidLoad() {
        super.viewDidLoad()
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        try? AVAudioSession.sharedInstance().setActive(true)
        view.backgroundColor = .black

        videoView.frame = view.bounds
        videoView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        // VLC zet op zijn eigen beeld een tik-herkenner; die ving de tik af, zodat de bediening niet meer verscheen.
        // Het beeld zelf hoeft geen tikken te krijgen: alles gaat naar het hele scherm (view)
        videoView.isUserInteractionEnabled = false
        view.addSubview(videoView)

        controls.frame = view.bounds
        controls.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        controls.backgroundColor = UIColor.black.withAlphaComponent(0.35)
        view.addSubview(controls)

        let close = symbolButton("xmark", size: 20, action: #selector(closeTapped))
        let back = symbolButton("gobackward.10", size: 28, action: #selector(back10))
        let fwd = symbolButton("goforward.10", size: 28, action: #selector(forward10))
        setPlayIcon(playing: true)
        playButton.tintColor = .white
        playButton.addTarget(self, action: #selector(togglePlay), for: .touchUpInside)

        let title = titleLabel
        title.text = titleText
        title.textColor = .white
        title.font = .boldSystemFont(ofSize: 17)

        timeLabel.textColor = .white
        timeLabel.font = .monospacedDigitSystemFont(ofSize: 13, weight: .medium)
        timeLabel.text = "0:00"
        if live {
            // Rood "LIVE"-label, geen tijdbalk en geen 10 s terug/vooruit
            timeLabel.text = "  LIVE  "
            timeLabel.font = .systemFont(ofSize: 13, weight: .heavy)
            timeLabel.backgroundColor = .systemRed
            timeLabel.layer.cornerRadius = 6
            timeLabel.clipsToBounds = true
            slider.isHidden = true
            back.isHidden = true
            fwd.isHidden = true
        }

        slider.minimumTrackTintColor = .white
        slider.maximumTrackTintColor = UIColor.white.withAlphaComponent(0.3)
        slider.addTarget(self, action: #selector(sliderStart), for: .touchDown)
        slider.addTarget(self, action: #selector(sliderMoved), for: .valueChanged)
        slider.addTarget(self, action: #selector(sliderEnd), for: [.touchUpInside, .touchUpOutside, .touchCancel])
        scrubLabel.font = .monospacedDigitSystemFont(ofSize: 17, weight: .bold)
        scrubLabel.textColor = .white
        scrubLabel.textAlignment = .center
        scrubLabel.backgroundColor = UIColor.black.withAlphaComponent(0.7)
        scrubLabel.layer.cornerRadius = 8
        scrubLabel.clipsToBounds = true
        scrubLabel.isHidden = true
        controls.addSubview(scrubLabel)

        spinner.color = .white
        spinner.hidesWhenStopped = true

        subsButton.setImage(UIImage(systemName: "captions.bubble", withConfiguration: Self.topIcon), for: .normal)
        subsButton.tintColor = .white
        if #available(iOS 14.0, *) { subsButton.showsMenuAsPrimaryAction = true }
        subsButton.isHidden = true

        airplay.tintColor = .white
        airplay.activeTintColor = .systemBlue
        if #available(iOS 13.0, *) { airplay.prioritizesVideoDevices = true }
        // Alle knoppen rechtsboven even groot: AirPlay als hetzelfde soort icoon, de systeemkiezer zit onzichtbaar erachter
        airplay.alpha = 0.011
        airplayButton.setImage(UIImage(systemName: "airplayvideo", withConfiguration: Self.topIcon), for: .normal)
        airplayButton.tintColor = .white
        airplayButton.addTarget(self, action: #selector(airplayTapped), for: .touchUpInside)
        NotificationCenter.default.addObserver(self, selector: #selector(routeChanged), name: AVAudioSession.routeChangeNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(leftApp), name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(audioInterrupted(_:)), name: AVAudioSession.interruptionNotification, object: nil)

        // Chromecast-knop (verschijnt alleen als er een Chromecast/tv in je wifi is)
        let castSlot = UIView()
        castSlot.translatesAutoresizingMaskIntoConstraints = false
        controls.addSubview(castSlot)
        let castButton = GCKUICastButton(frame: CGRect(x: 0, y: 0, width: 24, height: 24))
        castButton.tintColor = .white
        castButton.translatesAutoresizingMaskIntoConstraints = false
        castSlot.addSubview(castButton)
        NSLayoutConstraint.activate([
            castButton.centerXAnchor.constraint(equalTo: castSlot.centerXAnchor),
            castButton.centerYAnchor.constraint(equalTo: castSlot.centerYAnchor),
            castButton.widthAnchor.constraint(equalToConstant: 25),
            castButton.heightAnchor.constraint(equalToConstant: 25),
        ])
        castLabel.textColor = .white
        castLabel.font = .systemFont(ofSize: 17, weight: .semibold)
        castLabel.textAlignment = .center
        castLabel.numberOfLines = 2
        castLabel.isHidden = true
        castLabel.translatesAutoresizingMaskIntoConstraints = false
        view.insertSubview(castLabel, belowSubview: controls)
        NSLayoutConstraint.activate([
            castLabel.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            castLabel.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: -70),
            castLabel.widthAnchor.constraint(lessThanOrEqualTo: view.widthAnchor, constant: -40),
        ])
        GCKCastContext.sharedInstance().sessionManager.add(self)
        let pipButton = symbolButton("pip.enter", size: 19, action: #selector(pipTapped))
        pipButton.isHidden = !AVPictureInPictureController.isPictureInPictureSupported()
        // Instellingen (tandwiel): slaaptimer en ondertitelgrootte
        settingsButton.setImage(UIImage(systemName: "gearshape", withConfiguration: Self.topIcon), for: .normal)
        settingsButton.tintColor = .white
        if #available(iOS 14.0, *) { settingsButton.showsMenuAsPrimaryAction = true }
        buildSettingsMenu()
        // Zenders: naar links/rechts vegen = volgende/vorige zender (handig als je de telefoon liggend houdt)
        if live {
            for dir in [UISwipeGestureRecognizer.Direction.left, .right] {
                let sw = UISwipeGestureRecognizer(target: self, action: #selector(swiped(_:)))
                sw.direction = dir
                sw.delegate = self
                view.addGestureRecognizer(sw)
            }
        }
        for v in [close, back, fwd, playButton, title, timeLabel, slider, subsButton, airplay, airplayButton, pipButton, settingsButton] as [UIView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            controls.addSubview(v)
        }
        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.isUserInteractionEnabled = false
        view.addSubview(spinner)

        for (b, text, light) in [(introButton, "Intro overslaan", false), (nextButton, "Volgende aflevering", true)] {
            b.setTitle(text, for: .normal)
            b.titleLabel?.font = .systemFont(ofSize: 15, weight: .bold)
            b.setTitleColor(light ? .black : .white, for: .normal)
            b.backgroundColor = light ? .white : UIColor(white: 0.12, alpha: 0.8)
            b.layer.cornerRadius = 12
            b.layer.borderWidth = light ? 0 : 1.5
            b.layer.borderColor = UIColor(white: 1, alpha: 0.6).cgColor
            b.contentEdgeInsets = UIEdgeInsets(top: 12, left: 18, bottom: 12, right: 18)
            b.isHidden = true
            b.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(b)
            NSLayoutConstraint.activate([
                b.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -20),
                b.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -64),
            ])
        }
        introButton.addTarget(self, action: #selector(skipIntro), for: .touchUpInside)
        nextButton.addTarget(self, action: #selector(playNext), for: .touchUpInside)

        let g = controls.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            close.leadingAnchor.constraint(equalTo: g.leadingAnchor, constant: 16),
            close.topAnchor.constraint(equalTo: g.topAnchor, constant: 12),
            close.widthAnchor.constraint(equalToConstant: 44),
            close.heightAnchor.constraint(equalToConstant: 44),
            title.leadingAnchor.constraint(equalTo: close.trailingAnchor, constant: 12),
            title.centerYAnchor.constraint(equalTo: close.centerYAnchor),
            title.trailingAnchor.constraint(lessThanOrEqualTo: castSlot.leadingAnchor, constant: -16),
            castSlot.trailingAnchor.constraint(equalTo: pipButton.leadingAnchor, constant: -4),
            castSlot.centerYAnchor.constraint(equalTo: close.centerYAnchor),
            castSlot.widthAnchor.constraint(equalToConstant: 44),
            castSlot.heightAnchor.constraint(equalToConstant: 44),
            pipButton.trailingAnchor.constraint(equalTo: airplay.leadingAnchor, constant: -4),
            pipButton.centerYAnchor.constraint(equalTo: close.centerYAnchor),
            pipButton.widthAnchor.constraint(equalToConstant: 44),
            pipButton.heightAnchor.constraint(equalToConstant: 44),
            airplay.trailingAnchor.constraint(equalTo: subsButton.leadingAnchor, constant: -4),
            airplay.centerYAnchor.constraint(equalTo: close.centerYAnchor),
            airplay.widthAnchor.constraint(equalToConstant: 44),
            airplay.heightAnchor.constraint(equalToConstant: 44),
            airplayButton.centerXAnchor.constraint(equalTo: airplay.centerXAnchor),
            airplayButton.centerYAnchor.constraint(equalTo: airplay.centerYAnchor),
            airplayButton.widthAnchor.constraint(equalToConstant: 44),
            airplayButton.heightAnchor.constraint(equalToConstant: 44),
            settingsButton.trailingAnchor.constraint(equalTo: g.trailingAnchor, constant: -16),
            settingsButton.centerYAnchor.constraint(equalTo: close.centerYAnchor),
            settingsButton.widthAnchor.constraint(equalToConstant: 44),
            settingsButton.heightAnchor.constraint(equalToConstant: 44),
            subsButton.trailingAnchor.constraint(equalTo: settingsButton.leadingAnchor, constant: -4),
            subsButton.centerYAnchor.constraint(equalTo: close.centerYAnchor),
            subsButton.widthAnchor.constraint(equalToConstant: 44),
            subsButton.heightAnchor.constraint(equalToConstant: 44),
            playButton.centerXAnchor.constraint(equalTo: controls.centerXAnchor),
            playButton.centerYAnchor.constraint(equalTo: controls.centerYAnchor),
            back.centerYAnchor.constraint(equalTo: playButton.centerYAnchor),
            back.trailingAnchor.constraint(equalTo: playButton.leadingAnchor, constant: -64),
            fwd.centerYAnchor.constraint(equalTo: playButton.centerYAnchor),
            fwd.leadingAnchor.constraint(equalTo: playButton.trailingAnchor, constant: 64),
            slider.leadingAnchor.constraint(equalTo: g.leadingAnchor, constant: 20),
            slider.bottomAnchor.constraint(equalTo: g.bottomAnchor, constant: -16),
            slider.trailingAnchor.constraint(equalTo: timeLabel.leadingAnchor, constant: -12),
            timeLabel.trailingAnchor.constraint(equalTo: g.trailingAnchor, constant: -20),
            timeLabel.centerYAnchor.constraint(equalTo: slider.centerYAnchor),
            spinner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: view.centerYAnchor),
        ])

        view.clipsToBounds = true
        hint.textColor = .white
        hint.font = .boldSystemFont(ofSize: 15)
        hint.backgroundColor = UIColor.black.withAlphaComponent(0.55)
        hint.layer.cornerRadius = 10
        hint.clipsToBounds = true
        hint.alpha = 0
        hint.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(hint)
        NSLayoutConstraint.activate([hint.centerXAnchor.constraint(equalTo: view.centerXAnchor), hint.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 70), hint.heightAnchor.constraint(equalToConstant: 34)])

        // Tik: bediening tonen/verbergen. Dubbeltik of knijpen: heel beeld / beeld vullen (zoals in Apple's eigen speler)
        // Knoppen (kruisje, pauze, schuifbalk) krijgen hun tik altijd zelf: de gebaren hieronder kijken er niet naar
        let double = UITapGestureRecognizer(target: self, action: #selector(doubleTapped))
        double.numberOfTapsRequired = 2
        double.delegate = self
        view.addGestureRecognizer(double)
        let pinch = UIPinchGestureRecognizer(target: self, action: #selector(pinched(_:)))
        pinch.delegate = self
        view.addGestureRecognizer(pinch)
        let tap = UITapGestureRecognizer(target: self, action: #selector(toggleControls))
        tap.cancelsTouchesInView = false
        tap.require(toFail: double)
        tap.delegate = self
        view.addGestureRecognizer(tap) // hele scherm, ook de zwarte randen naast het beeld
        ownGestures = view.gestureRecognizers ?? []

        let media = VLCMedia(url: url)
        media.addOption(":network-caching=\(live ? Self.liveCaching : 2000)")
        Self.audioOptions(media)
        // Bij afspeellijsten met meerdere kwaliteiten (o.a. "HQ"-films): altijd de hoogste, het originele beeld
        media.addOption(":adaptive-logic=highest")
        media.addOption(":adaptive-maxwidth=3840")
        if start > 1 { media.addOption(":start-time=\(Int(start))") }
        player.media = media
        player.drawable = videoView
        player.delegate = self
        spinner.startAnimating()
        player.play()
        scheduleHide()
        scheduleBarChecks()
        // Na 7 seconden nog steeds geen beeld? Dan is deze bron kapot: sluiten zodat de app meteen de volgende probeert
        DispatchQueue.main.asyncAfter(deadline: .now() + 7) { [weak self] in
            guard let self = self, !self.everPlayed, !self.finished, !self.casting else { return }
            self.finish(ended: false)
        }
    }

    // Het hele beeld in de juiste verhouding (zwarte balken waar nodig), nooit uitgerekt of afgesneden
    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        fitVideo()
    }

    // ---- Beeld passend maken / vullen ----
    // De view is nooit groter dan het scherm: VLC zet de ondertitels onderaan het (bijgesneden) beeld, dus zo blijven ze
    // altijd zichtbaar en in het midden. "Vullen" snijdt in VLC zelf bij tot de verhouding van het scherm.
    private static let maxFillCut: CGFloat = 0.45
    private static let unitRect = CGRect(x: 0, y: 0, width: 1, height: 1)
    private var appliedGeometry: String?
    private var cropRect = VLCPlayerViewController.unitRect   // fracties van de bron die nu getoond worden
    private var lastSource = CGSize.zero

    private var sarPending = false
    private var nextSarCheck = Date.distantPast
    private func sourceInfo() -> (size: CGSize, sar: CGFloat)? {
        var size = player.videoSize
        var sar: CGFloat = 1
        let vids = (player.media?.tracksInformation as? [[String: Any]] ?? []).filter { ($0[VLCMediaTracksInformationType] as? String) == VLCMediaTracksInformationTypeVideo }
        let dims = { (t: [String: Any]) -> CGSize in CGSize(width: (t[VLCMediaTracksInformationVideoWidth] as? NSNumber)?.doubleValue ?? 0, height: (t[VLCMediaTracksInformationVideoHeight] as? NSNumber)?.doubleValue ?? 0) }
        // Het spoor dat nu speelt (bij wisselende kwaliteit kan dat een ander zijn dan het eerste; de laatste is de nieuwste)
        sarPending = true
        if let track = vids.last(where: { size.width > 0 ? dims($0) == size : dims($0).width > 0 }) ?? vids.last {
            let num = (track[VLCMediaTracksInformationSourceAspectRatio] as? NSNumber)?.doubleValue ?? 0
            let den = (track[VLCMediaTracksInformationSourceAspectRatioDenominator] as? NSNumber)?.doubleValue ?? 0
            if num > 0, den > 0 { sar = CGFloat(num / den); sarPending = false }
            if size.width <= 0 || size.height <= 0 { size = dims(track) }
        }
        // Pixelverhouding nog onbekend: af en toe opnieuw kijken (niet elke tik)
        if sarPending { nextSarCheck = Date().addingTimeInterval(1) }
        guard size.width >= 16, size.height >= 16 else { return nil }
        return (size, sar)
    }

    private func setCropGeometry(_ g: String?) {
        guard g != appliedGeometry else { return }
        appliedGeometry = g
        if everPlayed { refreshSubs() } // ondertitel op de nieuwe plek tekenen
        guard let g = g, let p = strdup(g) else { player.videoCropGeometry = nil; return }
        player.videoCropGeometry = p   // libvlc kopieert de tekst
        free(p)
    }

    private func resetCrop() {
        crop = (0, 0, 0, 0); cropped = false; lastBars = nil; lastSource = .zero
        barChecksStarted = false; cropChanges = 0
        cropRect = Self.unitRect
        appliedGeometry = ""           // forceer echt wissen in VLC
        setCropGeometry(nil)
    }

    private func fitVideo() {
        let b = view.bounds
        guard b.width > 0, b.height > 0 else { return }
        // Ander beeldformaat midden in de stream (andere kwaliteit, reclame): oude zwarte-balkenmeting geldt niet meer
        let vs = player.videoSize
        if lastSource != .zero, vs != .zero, vs != lastSource, cropped {
            crop = (0, 0, 0, 0); cropped = false; lastBars = nil
            scheduleBarChecks()
        }
        guard let src = sourceInfo() else {
            setCropGeometry(nil); cropRect = Self.unitRect
            if videoView.frame != b { videoView.frame = b }
            return
        }
        lastSource = vs
        let W = src.size.width, H = src.size.height
        let screenAR = b.width / b.height
        // 1. ingebakken zwarte balken eraf
        var r = CGRect(x: crop.left, y: crop.top, width: 1 - crop.left - crop.right, height: 1 - crop.top - crop.bottom)
        // 2. vullen: verder bijsnijden tot de verhouding van het scherm, in het midden (hooguit 45% per kant eraf)
        var cut = 0 // 1 = breedte bijgesneden, 2 = hoogte (precies tot de schermverhouding)
        if fill {
            let picAR = (r.width * W * src.sar) / (r.height * H)
            if picAR > screenAR * 1.005 {
                let keep = max(screenAR / picAR, 1 - Self.maxFillCut)
                if screenAR / picAR >= 1 - Self.maxFillCut { cut = 1 }
                r = r.insetBy(dx: r.width * (1 - keep) / 2, dy: 0)
            } else if picAR < screenAR / 1.005 {
                let keep = max(picAR / screenAR, 1 - Self.maxFillCut)
                if picAR / screenAR >= 1 - Self.maxFillCut { cut = 2 }
                r = r.insetBy(dx: 0, dy: r.height * (1 - keep) / 2)
            }
        }
        // 3. naar even bronpixels: afronden (niet afkappen) en de bijgesneden kant precies op de schermverhouding,
        //    zodat er bij vullen geen dun zwart randje overblijft
        let iw = Int(W), ih = Int(H)
        let even = { (v: CGFloat) -> Int in Int((v / 2).rounded()) * 2 }
        var cw = min(even(r.width * W), iw & ~1), ch = min(even(r.height * H), ih & ~1)
        if cut == 1 { cw = min(even(CGFloat(ch) * screenAR / src.sar), iw & ~1) }
        if cut == 2 { ch = min(even(CGFloat(cw) * src.sar / screenAR), ih & ~1) }
        let cx = max(0, min(even(r.minX * W + (r.width * W - CGFloat(cw)) / 2), (iw - cw) & ~1))
        let cy = max(0, min(even(r.minY * H + (r.height * H - CGFloat(ch)) / 2), (ih - ch) & ~1))
        let whole = cw < 16 || ch < 16 || (cx == 0 && cy == 0 && cw >= iw - 1 && ch >= ih - 1)
        setCropGeometry(whole ? nil : "\(cw)x\(ch)+\(cx)+\(cy)")
        cropRect = whole ? Self.unitRect : CGRect(x: CGFloat(cx) / W, y: CGFloat(cy) / H, width: CGFloat(cw) / W, height: CGFloat(ch) / H)
        // 4. view: altijd het hele scherm; VLC zet het (bijgesneden) beeld er zelf passend in. Een kleiner beeldvak liet
        //    VLC de ondertitel na het bijsnijden midden in beeld zetten (gezien in de simulator), bij het hele scherm niet.
        let f = b
        guard videoView.frame != f else { return }
        videoView.frame = f
        player.videoAspectRatio = nil
        player.scaleFactor = 0
    }

    // Bijsnijden springt in VLC; kort uit- en infaden verbergt dat
    private func refreshVideo(fade: Bool) {
        guard fade, everPlayed, videoView.window != nil else {
            fitVideo()
            return
        }
        UIView.animate(withDuration: 0.12, animations: { self.videoView.alpha = 0 }) { _ in
            self.fitVideo()
            UIView.animate(withDuration: 0.2, delay: 0.08, options: []) { self.videoView.alpha = 1 }
        }
    }

    // ---- Zwarte balken in het beeld zelf automatisch wegknippen ----
    // Sommige films hebben de zwarte balken "ingebakken" (bijv. een brede film in een 16:9-beeld). De speler meet een paar
    // keer (momentopnames) waar het beeld echt zwart is; alleen als twee metingen overeenkomen (een donkere scène telt
    // niet) wordt het weggeknipt, in VLC zelf, zodat de ondertitels gewoon in beeld blijven.
    private var crop: (top: CGFloat, bottom: CGFloat, left: CGFloat, right: CGFloat) = (0, 0, 0, 0)
    private var lastBars: [CGFloat]?
    private var cropped = false

    // Meten: vlak na het echte afspelen (na 1, 3, 5, 8, 12 s: de beslissing valt vóór de meeste ondertitels), daarna elke
    // 30 s (15 s zolang er bijgesneden is). Zo kan een
    // balk die er eerst wel en later niet is (intro, reclame) óók weer weg, en een balk die later komt alsnog.
    // Boven/onder wordt alleen aan de bovenkant gemeten: onderin staan ondertitels, die mogen de meting niet beïnvloeden.
    // VLC maakt de momentopname van het al bijgesneden beeld; we laten bij het knippen een smal zwart randje staan,
    // zodat te zien is of het beeld daar weer doorloopt.
    private var barGen = 0
    private var streak = 0        // zoveel metingen op rij kwamen overeen
    private var cropChanges = 0   // na 6 wijzigingen stoppen (nooit eindeloos heen en weer)
    private var barChecksStarted = false // metingen lopen pas vanaf het echte afspelen (niet vanaf het openen van het scherm)
    private var snapBusy = false         // er wordt al een momentopname gemaakt

    // Klaarzetten (openen / andere zender / ander beeldformaat). De metingen zelf starten pas zodra het beeld echt loopt
    // (eerste tijd > 1 s in mediaPlayerTimeChanged); als vangnet na 20 s toch, voor streams zonder bruikbare tijd.
    private func scheduleBarChecks() {
        barGen += 1
        let gen = barGen
        streak = 0; lastBars = nil
        barChecksStarted = false
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in
            guard let self = self, self.barGen == gen, !self.barChecksStarted, !self.finished else { return }
            self.startBarChecks()
        }
    }
    // Vanaf het echte afspelen: dicht op elkaar meten (1, 3, 5, 8, 12 s), daarna herhalen
    private func startBarChecks() {
        guard !barChecksStarted, !finished else { return }
        barChecksStarted = true
        barGen += 1                   // oude planning (en vangnet) vervalt
        let gen = barGen
        streak = 0; lastBars = nil
        for t in [1.0, 3.0, 5.0, 8.0, 12.0] {
            DispatchQueue.main.asyncAfter(deadline: .now() + t) { [weak self] in
                guard let self = self, self.barGen == gen, !self.finished else { return }
                self.detectBars()
                if t == 12 { self.repeatBarChecks(gen) }
            }
        }
    }
    // Daarna elke 30 s; terwijl er bijgesneden is elke 15 s (een balk die verdwijnt, bijv. na een intro, gaat zo snel weg)
    private func repeatBarChecks(_ gen: Int) {
        DispatchQueue.main.asyncAfter(deadline: .now() + (cropped ? 15 : 30)) { [weak self] in
            guard let self = self, self.barGen == gen, !self.finished, self.cropChanges < 6 else { return }
            self.detectBars()
            self.repeatBarChecks(gen)
        }
    }
    // Meting overgeslagen (nog geen beeld, geen momentopname, te donker): na 2 s opnieuw, hooguit `retry` keer
    private func retryBars(_ gen: Int, _ retry: Int) {
        guard retry > 0 else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            guard let self = self, self.barGen == gen, !self.finished else { return }
            self.detectBars(retry: retry - 1)
        }
    }

    static var debugLog: ((String) -> Void)? // alleen voor de zelftest
    private func detectBars(retry: Int = 2, confirm: Bool = false) {
        Self.debugLog?("detect: busy=\(snapBusy) playing=\(player.isPlaying) state=\(player.state.rawValue) seek=\(seekTarget != nil) vout=\(player.hasVideoOut)")
        guard !finished, !casting, !snapBusy else { return }
        let gen = barGen
        // Zonder videobeeld (alleen geluid, of midden in een kwaliteitswissel) gooit VLCKit bij saveVideoSnapshot een
        // ObjC-uitzondering die Swift niet kan opvangen: dan niet fotograferen
        guard player.isPlaying, player.state != .opening, seekTarget == nil, player.hasVideoOut, player.videoSize != .zero else { retryBars(gen, retry); return }
        let file = NSTemporaryDirectory() + "tv-snap-\(snapName).png"
        let shot = cropRect, src = sourceInfo()
        snapBusy = true
        player.saveVideoSnapshot(at: file, withWidth: 320, andHeight: 0)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            defer { try? FileManager.default.removeItem(atPath: file) }
            self?.snapBusy = false
            guard let self = self, !self.finished, self.barGen == gen else { return }
            let img0 = UIImage(contentsOfFile: file)?.cgImage
            Self.debugLog?("snap: img=\(img0.map { "\($0.width)x\($0.height)" } ?? "geen") raw=\(img0.flatMap { Self.blackBars(in: $0) }.map { "\($0)" } ?? "nil")")
            guard let img = img0, let raw = Self.blackBars(in: img) else {
                self.streak = 0
                self.retryBars(gen, retry)
                return
            }
            // Momentopname = heel bronbeeld, of het bijgesneden stuk (shot)?
            var r = shot
            if let src = src, r != Self.unitRect {
                let snapAR = CGFloat(img.width) / CGFloat(img.height)
                let fullAR = src.size.width * src.sar / src.size.height
                if abs(snapAR - fullAR) < abs(snapAR - fullAR * r.width / r.height) { r = Self.unitRect }
            }
            // Terugrekenen naar het hele bronbeeld. Een kant die door "vullen" verder is weggesneden dan de balk kunnen we
            // niet zien: die houdt zijn huidige waarde. Geen zwart randje meer = het beeld loopt daar weer door (0).
            let v: CGFloat = raw[2] > 0 ? r.minY + raw[0] * r.height : (abs(r.minY - self.crop.top) < 0.005 ? 0 : self.crop.top)
            let hz: CGFloat = raw[3] > 0 ? r.minX + raw[1] * r.width : (abs(r.minX - self.crop.left) < 0.005 ? 0 : self.crop.left)
            let bars = [v, hz]
            if let prev = self.lastBars, zip(prev, bars).allSatisfy({ abs($0 - $1) < 0.015 }) { self.streak += 1 } else { self.streak = 0 }
            self.lastBars = bars
            let want = bars.map { $0 > 0.03 ? min($0, 0.33) : 0 }
            let grow = want[0] > self.crop.top + 0.01 || want[1] > self.crop.left + 0.01
            let shrink = want[0] < self.crop.top - 0.01 || want[1] < self.crop.left - 0.01
            guard self.streak >= 1 else {
                // Balk lijkt weg (beeld loopt weer door): niet 15-30 s wachten maar over 2 s even nameten ter bevestiging
                if shrink && !confirm && self.cropChanges < 6 {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
                        guard let self = self, self.barGen == gen, !self.finished else { return }
                        self.detectBars(retry: 1, confirm: true)
                    }
                }
                return
            }
            guard grow || shrink else { return }
            // Kleiner maken (beeld loopt weer door): na 2 gelijke metingen. Groter maken: de eerste keer ook na 2 (snel, vóór
            // de ondertitels), daarna pas na 3 (een lange donkere scène is geen balk).
            if grow && self.cropChanges > 0 && self.streak < 2 { return }
            self.applyCrop(want)
        }
    }

    private func applyCrop(_ bars: [CGFloat]) {
        let t = bars[0], l = bars[1]
        crop = (t, t, l, l)
        cropped = t > 0 || l > 0
        cropChanges += 1
        streak = 0; lastBars = nil
        refreshVideo(fade: true) // ververst daarna ook de ondertitel (refreshSubs)
    }
    // Ander beeldvlak (balk weggeknipt, vullen aan/uit): een ondertitel die op dat moment in beeld staat bleef op de oude
    // plek hangen. Pas NA de nieuwe uitsnede even uit en weer aan, dan tekent VLC hem op de nieuwe plek.
    private var subsGen = 0
    private let snapName = UUID().uuidString
    private func refreshSubs() {
        subsGen += 1
        let gen = subsGen
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
            guard let self = self, !self.finished, self.subsGen == gen else { return }
            let idx = self.player.currentVideoSubTitleIndex
            guard idx >= 0 else { return }
            self.player.currentVideoSubTitleIndex = -1
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
                guard let self = self, !self.finished, self.subsGen == gen, self.player.currentVideoSubTitleIndex == -1 else { return }
                self.player.currentVideoSubTitleIndex = idx
            }
        }
    }

    // Aandeel zwart boven/onder en links/rechts (symmetrisch: de kleinste van de twee kanten, want ondertitels kunnen
    // in de onderste balk staan). nil = te donker beeld om iets over te zeggen.
    private static func blackBars(in img: CGImage) -> [CGFloat]? {
        let w = 192, h = max(2, Int(CGFloat(w) * CGFloat(img.height) / CGFloat(img.width)))
        var px = [UInt8](repeating: 0, count: w * h * 4)
        let drawn = px.withUnsafeMutableBytes { buf -> Bool in
            guard let ctx = CGContext(data: buf.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
            return true
        }
        guard drawn else { return nil }
        let luma = { (x: Int, y: Int) -> Int in let i = (y * w + x) * 4; return (Int(px[i]) * 3 + Int(px[i + 1]) * 6 + Int(px[i + 2])) / 10 }
        // Alleen echt zwart telt (een donkere scène is geen balk)
        let rowBlack = { (y: Int) -> Bool in (0..<w).allSatisfy { luma($0, y) < 18 } }
        let colBlack = { (x: Int) -> Bool in (0..<h).allSatisfy { luma(x, $0) < 18 } }
        let rowMax = { (y: Int) -> Int in (0..<w).map { luma($0, y) }.max() ?? 0 }
        let colMax = { (x: Int) -> Int in (0..<h).map { luma(x, $0) }.max() ?? 0 }
        if rowBlack(h / 2) || colBlack(w / 2) { return nil } // middenin zwart: donkere scène, niet meten
        // Boven/onder: alleen de bovenkant meten (onderin staan ondertitels)
        var top = 0; while top < h / 3 && rowBlack(top) { top += 1 }
        var left = 0; while left < w / 3 && colBlack(left) { left += 1 }
        var right = 0; while right < w / 3 && colBlack(w - 1 - right) { right += 1 }
        // Een balk heeft een duidelijke rand: direct daarna echt beeld. Anders twijfel: deze keer niet meten
        if top > 0 && top < h / 3 && rowMax(top) < 40 { return nil }
        if top >= h / 3 { return nil }
        // Echte balk: ook onderin zijn de hoeken zwart (buiten de ondertitels). Zwarte lucht bovenin is geen balk
        let cb = w / 8
        if top > 0, !(h - top..<h).allSatisfy({ y in (0..<cb).allSatisfy { luma($0, y) < 18 } && (w - cb..<w).allSatisfy { luma($0, y) < 18 } }) { return nil }
        if left > 0 && left < w / 3 && colMax(left) < 40 { return nil }
        if right > 0 && right < w / 3 && colMax(w - 1 - right) < 40 { return nil }
        let side = min(left, right)
        // Marge van 2 meetrijen: na het knippen blijft een smal zwart randje over, waaraan te zien is of het beeld weer doorloopt
        let tb = max(0, CGFloat(top) - 3) / CGFloat(h), lr = max(0, CGFloat(side) - 3) / CGFloat(w)
        // [boven/onder, links/rechts (met marge), diepte zwart bovenaan, diepte zwart zijkant]
        return [tb, lr, CGFloat(top) / CGFloat(h), CGFloat(side) / CGFloat(w)]
    }

    private var fill = false // altijd openen met het hele beeld; vullen alleen voor deze keer (knijpen/dubbeltik)
    private let hint = UILabel()

    private func setFill(_ on: Bool) {
        guard on != fill else { return }
        fill = on
        refreshVideo(fade: true)
        hint.text = on ? "  Beeld vullen  " : "  Heel beeld  "
        hint.layer.removeAllAnimations()
        hint.alpha = 1
        UIView.animate(withDuration: 0.4, delay: 1.0, options: []) { self.hint.alpha = 0 }
    }
    @objc private func pinched(_ g: UIPinchGestureRecognizer) {
        if g.state == .ended, abs(g.scale - 1) > 0.15 { setFill(g.scale > 1) }
    }
    @objc private func doubleTapped() { setFill(!fill) }

    // VLC hangt bij elk nieuw beeld (vooral bij live: elke zender, elke herverbinding) een eigen tik-herkenner aan het
    // scherm. Die won van de onze, waardoor tikken de bediening niet meer liet zien. Alles wat niet van ons is: weg.
    private var ownGestures: [UIGestureRecognizer] = []
    private var gesturesChecked = false
    private func stripForeignGestures() {
        func strip(_ v: UIView) {
            for g in v.gestureRecognizers ?? [] where !ownGestures.contains(where: { $0 === g }) {
                Self.debugLog?("vreemde tik-herkenner weg: \(type(of: g)) op \(type(of: v))")
                v.removeGestureRecognizer(g)
            }
            for s in v.subviews where s === videoView || s.isDescendant(of: videoView) { strip(s) }
        }
        strip(view)
        for s in videoView.subviews { strip(s) }
        videoView.gestureRecognizers?.forEach { videoView.removeGestureRecognizer($0) }
    }
    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        !ownGestures.contains(where: { $0 === other }) // nooit verliezen van een vreemde herkenner
    }
    func gestureRecognizer(_ g: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        var v = touch.view
        while let x = v, x !== view { if x is UIControl || x is AVRoutePickerView { return false }; v = x.superview }
        return true
    }

    private func symbolButton(_ name: String, size: CGFloat, action: Selector) -> UIButton {
        let b = UIButton(type: .system)
        b.setImage(UIImage(systemName: name, withConfiguration: UIImage.SymbolConfiguration(pointSize: size, weight: .semibold)), for: .normal)
        b.tintColor = .white
        b.addTarget(self, action: action, for: .touchUpInside)
        return b
    }

    private func setPlayIcon(playing: Bool) {
        playButton.setImage(UIImage(systemName: playing ? "pause.fill" : "play.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 44, weight: .semibold)), for: .normal)
    }

    // Doorspoelen: het doel onthouden tot VLC daar echt is. Zo springt de balk niet even terug, telt een tweede
    // tik op +10 vanaf het doel (niet vanaf de oude plek) en wordt bij sluiten de juiste plek bewaard.
    private var seekTarget: Double?
    private var seekAt = Date.distantPast
    private var rawSeconds: Double { Double(player.time.intValue) / 1000 }
    private var seconds: Double { seekTarget ?? rawSeconds }
    private func seek(to target: Double) {
        let len = length
        let t = max(0, len > 0 ? min(target, len - 3) : target)
        seekTarget = t; seekAt = Date()
        player.time = VLCTime(int: Int32(t * 1000))
        spinner.startAnimating()
        showTime()
        onProgress?(t, len); lastProgress = t
    }
    private func showTime() {
        guard !live else { return }
        let len = length, t = seconds
        if !seeking && len > 0 { slider.value = Float(min(1, t / len)) }
        timeLabel.text = len > 0 ? format(t) + " / " + format(len) : format(t)
    }

    private func format(_ s: Double) -> String {
        let t = max(0, Int(s)), h = t / 3600, m = (t / 60) % 60, x = t % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, x) : String(format: "%d:%02d", m, x)
    }

    private func scheduleHide() {
        hideTimer?.invalidate()
        hideTimer = Timer.scheduledTimer(withTimeInterval: 3.5, repeats: false) { [weak self] _ in
            guard let self = self, self.player.isPlaying, !self.seeking else { return }
            UIView.animate(withDuration: 0.3) { self.controls.alpha = 0 }
        }
    }

    @objc private func toggleControls() {
        let show = controls.alpha < 0.5
        UIView.animate(withDuration: 0.25) { self.controls.alpha = show ? 1 : 0 }
        if show { scheduleHide() }
    }

    @objc private func togglePlay() {
        if player.isPlaying { pausePlayback() } else { resumePlayback() }
        scheduleHide()
    }
    // Verder na pauze (of na een telefoontje/Siri): VLC liet het geluid soms pas na een tijdje terugkomen.
    // Geluid weer aanzetten en het geluidsspoor opnieuw kiezen = de geluidsdecoder start meteen opnieuw.
    // Verder na pauze (of na een telefoontje/Siri). VLC liet het geluid na pauze soms pas na seconden terugkomen,
    // omdat de geluidsklok opnieuw moest gelijklopen. Daarom niet "gewoon doorspelen" maar opnieuw starten op precies
    // dezelfde plek: beeld en geluid beginnen dan samen. Live: na een pauze gewoon weer live (verse verbinding).
    private var pausedAt: Date?
    private func pausePlayback() {
        player.pause(); setPlayIcon(playing: false); pausedAt = Date(); spinner.stopAnimating()
        if !live && everPlayed { onProgress?(seconds, length) }
    }
    private func resumePlayback() {
        try? AVAudioSession.sharedInstance().setActive(true)
        setPlayIcon(playing: true)
        let paused = pausedAt.map { Date().timeIntervalSince($0) } ?? 0
        pausedAt = nil
        if live, paused > 1.5, let u = player.media?.url {
            spinner.startAnimating()
            let media = VLCMedia(url: u)
            media.addOption(":network-caching=\(Self.liveCaching)")
            media.addOption(":adaptive-logic=highest")
            Self.audioOptions(media)
            audioChecked = false
            player.media = media
            player.play()
            return
        }
        let t = player.time
        player.play()
        guard !live, paused > 0.3, t.intValue > 0 else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
            guard let self = self, !self.finished, !self.casting else { return }
            // Alleen als er intussen niet al doorgespoeld is
            if abs(Int(self.player.time.intValue) - Int(t.intValue)) < 1500 { self.player.time = t }
        }
    }
    private var wasPlayingBeforeInterruption = false
    @objc private func audioInterrupted(_ n: Notification) {
        guard let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self = self, !self.finished, !self.casting else { return }
            if type == .began {
                self.wasPlayingBeforeInterruption = self.player.isPlaying || self.player.state == .buffering
                if self.wasPlayingBeforeInterruption { self.pausePlayback() }
            } else if self.wasPlayingBeforeInterruption {
                self.wasPlayingBeforeInterruption = false
                self.resumePlayback()
            }
        }
    }
    @objc private func back10() { seek(to: seconds - 10); scheduleHide() }
    @objc private func forward10() { seek(to: seconds + 10); scheduleHide() }
    @objc private func sliderStart() { seeking = true; hideTimer?.invalidate(); placeScrub() }
    @objc private func sliderMoved() {
        let len = length
        if len > 0 { timeLabel.text = format(Double(slider.value) * len) + " / " + format(len) }
        placeScrub()
    }
    // Grote tijd boven het bolletje terwijl je schuift (zoals Netflix), zodat je precies ziet waar je heen gaat
    private func placeScrub() {
        let len = length
        guard len > 0, !live else { scrubLabel.isHidden = true; return }
        scrubLabel.text = format(Double(slider.value) * len)
        let thumb = slider.thumbRect(forBounds: slider.bounds, trackRect: slider.trackRect(forBounds: slider.bounds), value: slider.value)
        let c = slider.convert(CGPoint(x: thumb.midX, y: thumb.minY), to: controls)
        let w: CGFloat = 96, h: CGFloat = 34
        scrubLabel.frame = CGRect(x: min(max(c.x - w / 2, 8), controls.bounds.width - w - 8), y: c.y - h - 10, width: w, height: h)
        scrubLabel.isHidden = false
        // Voorbeeldbeeldje erboven (zoals Netflix): per 10 seconden, het laatst gevraagde wint
        if thumbs == nil, !live { setupThumbs() }
        guard let th = thumbs, th.usable else { scrubImage.isHidden = true; return }
        let iw: CGFloat = 208, ih: CGFloat = 117
        scrubImage.frame = CGRect(x: min(max(c.x - iw / 2, 8), controls.bounds.width - iw - 8), y: scrubLabel.frame.minY - ih - 6, width: iw, height: ih)
        let t = Int((Double(slider.value) * len / 10).rounded()) * 10
        thumbWant = t
        if let img = th.cached(t) { scrubImage.image = img; scrubImage.alpha = 1 } else { scrubImage.alpha = scrubImage.image == nil ? 0 : 0.55 }
        scrubImage.isHidden = false
        th.request(t, length: len)
    }
    private func setupThumbs() {
        let th = ScrubThumbs(url: player.media?.url ?? url)
        th.onImage = { [weak self] t, img in
            guard let self = self, self.seeking, t == self.thumbWant else { return }
            self.scrubImage.image = img; self.scrubImage.alpha = 1
        }
        thumbs = th
        scrubImage.contentMode = .scaleAspectFill
        scrubImage.clipsToBounds = true
        scrubImage.layer.cornerRadius = 8
        scrubImage.layer.borderWidth = 2
        scrubImage.layer.borderColor = UIColor.white.withAlphaComponent(0.85).cgColor
        scrubImage.backgroundColor = UIColor.black.withAlphaComponent(0.6)
        scrubImage.isHidden = true
        controls.addSubview(scrubImage)
    }
    @objc private func sliderEnd() {
        seeking = false
        scrubLabel.isHidden = true
        scrubImage.isHidden = true
        let len = length
        if len > 0 { seek(to: Double(slider.value) * len) } else { player.position = slider.value }
        scheduleHide()
    }
    @objc private func closeTapped() { finish(ended: false, user: true) }
    @objc private func pipTapped() {
        guard !finished else { return }
        finished = true
        let t = everPlayed ? seconds : 0
        player.stop()
        closeQuickly { [weak self] in self?.onPip?(t) }
    }

    // Sluiten en meteen terugdraaien, zonder draai-animatie: tijdens die animatie moest de hele app-pagina
    // steeds opnieuw worden opgebouwd, dat gaf haperingen. Nu staat hij in één keer goed.
    // Een zwart vlak dekt het draaien af tot de app-pagina zich opnieuw heeft geschikt: zo zie je geen half gedraaid scherm.
    private func closeQuickly(_ then: @escaping () -> Void) {
        let back = presentingViewController
        let cover = MainViewController.coverScreen(view.window)
        MainViewController.closingPlayer = true
        UIView.setAnimationsEnabled(false)
        dismiss(animated: false) {
            MainViewController.backToPortrait(back)
            MainViewController.settle(back, cover: cover)
            then()
        }
    }
    @objc private func skipIntro() {
        guard let i = shownWin, i < skipWins.count else { return }
        skipWins[i].done = true; shownWin = nil; introButton.isHidden = true
        seek(to: skipWins[i].e + 0.3)
    }
    // Meteen door naar de volgende aflevering (de app start die na "afgelopen")
    @objc private func playNext() { nextButton.isHidden = true; finish(ended: true) }

    private func updateSeriesButtons() {
        let len = length, t = seconds
        // Terug gespoeld tot vóór een stuk: dan mag de knop daar opnieuw komen
        for i in skipWins.indices where t < skipWins[i].s - 1 { skipWins[i].at = nil; skipWins[i].done = false }
        shownWin = nil
        if series, let i = skipWins.firstIndex(where: { !$0.done && t >= $0.s - 0.5 && t < $0.e - 1 && (len <= 0 || $0.e < len) }) {
            if skipWins[i].at == nil { skipWins[i].at = t }
            if let at = skipWins[i].at, t - at <= 10, t >= at - 1 { shownWin = i }
        }
        if let i = shownWin { introButton.setTitle(skipWins[i].label, for: .normal); introButton.isHidden = false } else { introButton.isHidden = true }
        let left = len - t
        // Aftiteling bekend (en geen extra scène erna): bij de aftiteling 10 s aftellen, dan de volgende aflevering
        if let cr = credits, !nextTitle.isEmpty, !nextCancelled, len > 0, len - cr >= 5, len - cr <= 420 {
            if t >= cr {
                let wait = cr + 10 - t
                if wait <= 0 { if !autoNexted { autoNexted = true; playNext() }; return }
                nextButton.setTitle("Volgende aflevering · \(nextTitle) (\(Int(wait.rounded(.up))))", for: .normal)
                nextButton.isHidden = false
            } else { nextButton.isHidden = true }
        } else if !nextTitle.isEmpty && !nextCancelled && len > 60 && left <= 15 && left >= 0 {
            nextButton.setTitle("Volgende aflevering · \(nextTitle) (\(Int(left.rounded(.up))))", for: .normal)
            nextButton.isHidden = false
        } else { nextButton.isHidden = true }
    }

    // App weggeveegd: niet stiekem doorspelen, anders blijft er een scherm bezet (Chromecast speelt gewoon door op de tv)
    @objc private func leftApp() {
        if !live && everPlayed { onProgress?(seconds, length) }
        guard !casting else { return }
        finish(ended: false, user: true)
    }

    @objc private func routeChanged() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, !self.finished else { return }
            let toTV = AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .airPlay }
            guard toTV else { return }
            self.finished = true
            let t = self.everPlayed ? self.seconds : 0
            self.player.stop()
            self.closeQuickly { [weak self] in self?.onAirPlay?(t) }
        }
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        if GCKCastContext.isSharedInstanceInitialized() { GCKCastContext.sharedInstance().sessionManager.remove(self) }
    }

    // ---- Chromecast: tv gekozen → daar verder op dezelfde plek, de telefoon pauzeert ----
    private func castToTV(_ session: GCKCastSession) {
        guard !finished, let client = session.remoteMediaClient else { return }
        // Live speelt hier als .ts (scherm komt na sluiten meteen vrij), Chromecast kan alleen de .m3u8 van dezelfde zender
        let castURL = url.pathExtension.lowercased() == "ts" ? url.deletingPathExtension().appendingPathExtension("m3u8") : url
        let ext = castURL.pathExtension.lowercased()
        let builder = GCKMediaInformationBuilder(contentURL: castURL)
        builder.streamType = live ? .live : .buffered
        builder.contentType = ext == "m3u8" ? "application/x-mpegURL" : ext == "mkv" ? "video/x-matroska" : "video/mp4"
        if ext == "m3u8" { builder.hlsSegmentFormat = .TS; builder.hlsVideoSegmentFormat = .MPEG2_TS }
        let md = GCKMediaMetadata(metadataType: .movie)
        md.setString(titleText, forKey: kGCKMetadataKeyTitle)
        builder.metadata = md
        let opts = GCKMediaLoadOptions()
        opts.autoplay = true
        opts.playPosition = live ? 0 : (everPlayed ? seconds : start)
        client.loadMedia(builder.build(), with: opts)
        casting = true
        player.pause()
        setPlayIcon(playing: false)
        castLabel.text = "Speelt af op \(session.device.friendlyName ?? "je tv")"
        castLabel.isHidden = false
    }
    func sessionManager(_ sessionManager: GCKSessionManager, didStart session: GCKCastSession) { castToTV(session) }
    func sessionManager(_ sessionManager: GCKSessionManager, didResumeCastSession session: GCKCastSession) { castToTV(session) }
    func sessionManager(_ sessionManager: GCKSessionManager, didEnd session: GCKCastSession, withError error: Error?) {
        guard casting else { return }
        casting = false
        castLabel.isHidden = true
        resumePlayback()
    }

    // Stond AirPlay al aan voordat je op afspelen tikte? Dan meteen via Apple's speler naar de tv
    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        routeChanged()
        // Al verbonden met een Chromecast? Dan meteen daarheen
        if let s = GCKCastContext.sharedInstance().sessionManager.currentCastSession { castToTV(s) }
        else if castFirst { castFirst = false; GCKCastContext.sharedInstance().presentCastDialog() }
    }

    private func finish(ended: Bool, user: Bool = false) {
        if finished { return }
        finished = true
        hideTimer?.invalidate()
        sleepTimer?.invalidate()
        thumbs?.stop(); thumbs = nil
        barGen += 1
        for f in tempFiles { try? FileManager.default.removeItem(at: f) }
        tempFiles = []
        let t = everPlayed ? seconds : 0
        let len = length
        player.stop()
        closeQuickly { [weak self] in self?.onExit?(t, ended, len, user) }
    }

    func mediaPlayerStateChanged(_ aNotification: Notification) {
        stripForeignGestures()
        switch player.state {
        case .buffering, .opening: if !player.isPlaying { spinner.startAnimating() }
        case .playing: spinner.stopAnimating(); everPlayed = true; fitVideo()
        case .ended where casting, .error where casting:
            break // speelt op de tv: de (gepauzeerde) telefoon-stream mag wegvallen
        case .ended:
            // Alleen echt "afgelopen" als we bij het einde zijn; valt de stream halverwege weg, dan onthouden waar je was
            finish(ended: length <= 0 || seconds >= length - 120)
        case .error:
            // Geen melding: de app probeert dan meteen vanzelf een andere versie of bron
            finish(ended: false)
        default: break
        }
    }

    // ---- Geluid: nooit het spoor met audiodescriptie ----
    // Sommige programma's hebben naast het gewone geluid een spoor waarop een verteller uitlegt wat er in beeld
    // gebeurt (voor blinden). Staat VLC daarop, dan meteen naar het gewone spoor.
    private var audioChecked = false
    private static func isDescription(_ name: String) -> Bool {
        name.range(of: "visual|impaired|descri|narrat|verteller|commentary|slechtzien|blinden|\\[qad\\]|\\[nar\\]", options: [.regularExpression, .caseInsensitive]) != nil
            || name.range(of: "\\bAD\\b", options: .regularExpression) != nil
    }
    private func enforceAudio() {
        guard !audioChecked, player.time.intValue > 600 else { return }
        guard let names = player.audioTrackNames as? [String], let indexes = player.audioTrackIndexes as? [NSNumber] else { return }
        let tracks = zip(names, indexes).filter { $0.1.int32Value >= 0 }
        // Sporen komen soms pas na een paar seconden binnen: tot 15 s blijven kijken
        if tracks.count < 2 { if player.time.intValue > 15000 { audioChecked = true }; return }
        audioChecked = true
        let current = player.currentAudioTrackIndex
        guard let now = tracks.first(where: { $0.1.int32Value == current }), Self.isDescription(now.0),
              let normal = tracks.first(where: { !Self.isDescription($0.0) }) else { return }
        player.currentAudioTrackIndex = normal.1.int32Value
    }

    // ---- Ondertiteling: alleen Nederlands en Engels, de rest eruit gefilterd ----
    private static let prefKey = "tvSubtitleLanguage" // "nl", "en" of "off" (standaard: nl)

    private func subtitleChoices() -> [(name: String, index: Int32, lang: String)] {
        guard let names = player.videoSubTitlesNames as? [String],
              let indexes = player.videoSubTitlesIndexes as? [NSNumber] else { return [] }
        // Per taal de volledige ondertitel kiezen: niet de "forced"-variant (alleen buitenlandse stukjes)
        // en liefst niet de doven/slechthorenden-versie met [geluiden] ertussen
        var best: [String: (score: Int, index: Int32)] = [:]
        for (n, i) in zip(names, indexes) where i.int32Value >= 0 && !externalIdx.values.contains(i.int32Value) {
            let l = n.lowercased()
            let isNL = l.contains("dut") || l.contains("nld") || l.contains("dutch") || l.contains("nederlands") || l.contains("vlaams") || l.range(of: "\\bnl\\b", options: .regularExpression) != nil
            let isEN = !isNL && (l.contains("eng") || l.range(of: "\\ben\\b", options: .regularExpression) != nil)
            let lang = isNL ? "nl" : (isEN ? "en" : "")
            if lang.isEmpty { continue }
            var score = 0
            if l.contains("forced") || l.contains("geforceerd") || l.contains("signs") { score -= 10 }
            if l.contains("sdh") || l.contains("hearing") || l.contains("cc") || l.contains("doven") { score -= 2 }
            if l.contains("full") || l.contains("volledig") { score += 1 }
            if let b = best[lang], b.score >= score { continue }
            best[lang] = (score, i.int32Value)
        }
        var out = best.map { (name: $0.key == "nl" ? "Nederlands" : "English", index: $0.value.index, lang: $0.key) }
        // Heeft de film zelf ondertitels (Nederlands of Engels)? Dan alleen die, zoals vroeger. Die van internet
        // alleen voor films en afleveringen zonder eigen ondertitels.
        for lang in ["nl", "en"] where best.isEmpty && external[lang] != nil {
            out.append((name: lang == "nl" ? "Nederlands" : "English", index: externalIdx[lang] ?? -2, lang: lang))
        }
        return out.sorted { $0.lang == "nl" && $1.lang != "nl" }
    }

    // Zodra de film loopt zijn de ondertitels bekend: Nederlands aan (of je eigen keuze), andere talen nooit.
    // VLC zet een ondertitel die in de film als "standaard" staat zelf aan, ook later nog als die pas na het starten
    // verschijnt. Daarom bij elke stap controleren: uit blijft uit, en nieuwe ondertitels krijgen meteen je eigen keuze.
    private func enforceSubtitles() {
        if UserDefaults.standard.string(forKey: Self.prefKey) == "off" && player.currentVideoSubTitleIndex >= 0 {
            player.currentVideoSubTitleIndex = -1
        }
        let count = (player.videoSubTitlesIndexes as? [NSNumber])?.count ?? 0
        guard player.time.intValue > 800 else { return }
        if !subsApplied { subsApplied = true; subsSeen = count; applySubtitles(); return }
        guard count != subsSeen else { return }
        subsSeen = count
        // Er kwam een spoor bij of ging er een weg (bijv. andere kwaliteit): alleen opnieuw kiezen als het gekozen spoor
        // weg is of er nog niets gekozen was. Anders blijft de ondertitel precies zoals hij was (geen sprong).
        let cur = player.currentVideoSubTitleIndex
        let pref = UserDefaults.standard.string(forKey: Self.prefKey) ?? "nl"
        if (cur >= 0 && !subIndexes().contains(cur)) || (cur < 0 && pref != "off" && externalLoading.isEmpty) { applySubtitles() }
        else { buildSubtitleMenu(subtitleChoices()) }
    }

    private func applySubtitles() {
        let choices = subtitleChoices()
        let pref = UserDefaults.standard.string(forKey: Self.prefKey) ?? "nl"
        if pref != "off", let pick = choices.first(where: { $0.lang == pref }) ?? choices.first {
            // Eerst een paar seconden kijken of de film eigen ondertitels heeft; pas daarna die van internet
            if pick.index == -2 && player.time.intValue < 5000 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
                    guard let self = self, !self.finished else { return }
                    self.applySubtitles()
                }
                buildSubtitleMenu(choices)
                return
            }
            if pick.index == -2 { loadExternal(pick.lang) } else { player.currentVideoSubTitleIndex = pick.index }
        } else {
            player.currentVideoSubTitleIndex = -1 // geen ondertitel (ook geen andere taal)
        }
        buildSubtitleMenu(choices)
    }

    private func buildSubtitleMenu(_ choices: [(name: String, index: Int32, lang: String)]) {
        guard #available(iOS 14.0, *) else { return }
        subsButton.isHidden = choices.isEmpty
        let current = player.currentVideoSubTitleIndex
        var actions: [UIMenuElement] = [UIAction(title: "Uit", state: current < 0 ? .on : .off) { [weak self] _ in
            UserDefaults.standard.set("off", forKey: Self.prefKey)
            self?.subsGen += 1
            self?.player.currentVideoSubTitleIndex = -1
            self?.buildSubtitleMenu(choices)
        }]
        for c in choices {
            actions.append(UIAction(title: c.name, state: current == c.index ? .on : .off) { [weak self] _ in
                UserDefaults.standard.set(c.lang, forKey: Self.prefKey)
                self?.subsGen += 1
                if c.index == -2 { self?.loadExternal(c.lang) } else { self?.player.currentVideoSubTitleIndex = c.index }
                self?.buildSubtitleMenu(choices)
            })
        }
        // Loopt de ondertitel niet gelijk met het beeld (komt vaker voor bij die van internet)? Eerder of later zetten
        if current >= 0 {
            let delay = Double(player.currentVideoSubTitleDelay) / 1_000_000
            let shift = { [weak self] (d: Double) in
                guard let self = self else { return }
                self.player.currentVideoSubTitleDelay = Int((Double(self.player.currentVideoSubTitleDelay) / 1_000_000 + d) * 1_000_000)
                self.buildSubtitleMenu(choices)
            }
            let sync = UIMenu(title: delay == 0 ? "Gelijk zetten" : String(format: "Gelijk zetten (%+.1f s)", delay), children: [
                UIAction(title: "0,5 s eerder") { _ in shift(-0.5) },
                UIAction(title: "0,5 s later") { _ in shift(0.5) },
            ])
            actions.append(sync)
        }
        subsButton.menu = UIMenu(title: "Ondertiteling", children: actions)
    }

    func mediaPlayerTimeChanged(_ aNotification: Notification) {
        let vs = player.videoSize
        if !everPlayed || (vs != lastSource && (vs != .zero || lastSource == .zero)) || (sarPending && Date() > nextSarCheck) { fitVideo() }
        // Verder kijken: sommige streams negeren de starttijd, dan zelf naar die plek springen
        if let tgt = seekTarget {
            // Pas loslaten als VLC bij het doel is (of na 8 s, dan is er iets anders aan de hand)
            if abs(rawSeconds - tgt) < 2.5 || Date().timeIntervalSince(seekAt) > 8 { seekTarget = nil } else { return }
        }
        if !startChecked && rawSeconds > 0.5 {
            startChecked = true
            if start > 30 && rawSeconds < start - 10 { seek(to: start); return }
        }
        if !gesturesChecked && rawSeconds > 0.5 { gesturesChecked = true; stripForeignGestures() }
        // Zwarte-balkenmetingen tellen vanaf het echte afspelen
        if !barChecksStarted && rawSeconds > 1 { startBarChecks() }
        everPlayed = true
        spinner.stopAnimating()
        enforceSubtitles()
        enforceAudio()
        if abs(seconds - lastProgress) >= 5 { lastProgress = seconds; onProgress?(seconds, length) }
        if !live { updateSeriesButtons() }
        if seeking || live { return }
        showTime()
    }
}

// ---- Voorbeeldbeeldjes bij het doorspoelen (zoals Netflix) ----
// .mp4: Apple's AVAssetImageGenerator (leest alleen het dichtstbijzijnde sleutelbeeld: snel en weinig data).
// Andere bestanden (.mkv e.d.): VLC's eigen beeldjesmaker. Hetzelfde (al doorverwezen) adres als de film,
// één tegelijk, het laatst gevraagde wint, per 10 seconden onthouden. Lukt het twee keer niet (bijv. alle
// schermen bezet), dan alleen de tijd tonen; de film zelf merkt er niets van.
final class ScrubThumbs: NSObject, VLCMediaThumbnailerDelegate {
    private let url: URL
    private var generator: AVAssetImageGenerator?
    private var cache: [Int: UIImage] = [:]
    private var busy = false
    private var want: Int?
    private var fails = 0
    private var vlcThumb: VLCMediaThumbnailer?
    private var vlcFor = 0
    private var length: Double = 0
    var onImage: ((Int, UIImage) -> Void)?

    init(url: URL) {
        self.url = url
        super.init()
        if ["mp4", "m4v", "mov"].contains(url.pathExtension.lowercased()) {
            let g = AVAssetImageGenerator(asset: AVURLAsset(url: url))
            g.appliesPreferredTrackTransform = true
            g.maximumSize = CGSize(width: 416, height: 234)
            g.requestedTimeToleranceBefore = CMTime(seconds: 8, preferredTimescale: 600)
            g.requestedTimeToleranceAfter = CMTime(seconds: 8, preferredTimescale: 600)
            generator = g
        }
    }
    var usable: Bool { fails < 2 }
    func cached(_ t: Int) -> UIImage? { cache[t] }
    func request(_ t: Int, length: Double) {
        self.length = length
        if let img = cache[t] { onImage?(t, img); return }
        want = t
        next()
    }
    private func next() {
        guard !busy, usable, let t = want else { return }
        if let img = cache[t] { want = nil; onImage?(t, img); return }
        busy = true
        if let g = generator {
            g.generateCGImagesAsynchronously(forTimes: [NSValue(time: CMTime(seconds: Double(t), preferredTimescale: 600))]) { [weak self] _, cg, _, _, _ in
                let img = cg.map { UIImage(cgImage: $0) }
                DispatchQueue.main.async { self?.finish(t, img) }
            }
        } else {
            guard length > 0 else { busy = false; return }
            let th = VLCMediaThumbnailer(media: VLCMedia(url: url), andDelegate: self)
            th.thumbnailWidth = 416
            th.thumbnailHeight = 234
            th.snapshotPosition = Float(min(0.99, max(0.0, Double(t) / length)))
            vlcThumb = th; vlcFor = t
            th.fetchThumbnail()
        }
    }
    private func finish(_ t: Int, _ img: UIImage?) {
        busy = false
        if let img = img {
            fails = 0
            if cache.count > 300 { cache.removeAll() }
            cache[t] = img
            onImage?(t, img)
        } else { fails += 1 }
        if want == t { want = nil }
        next()
    }
    func mediaThumbnailer(_ mediaThumbnailer: VLCMediaThumbnailer, didFinishThumbnail thumbnail: CGImage) {
        let img = UIImage(cgImage: thumbnail)
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.vlcThumb = nil
            self.finish(self.vlcFor, img)
        }
    }
    func mediaThumbnailerDidTimeOut(_ mediaThumbnailer: VLCMediaThumbnailer) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.vlcThumb = nil
            self.finish(self.vlcFor, nil)
        }
    }
    func stop() { generator?.cancelAllCGImageGeneration(); vlcThumb = nil; want = nil; onImage = nil }
}

// Tijden (in seconden) van recap, intro en begin aftiteling; post = er komt nog een scène na de aftiteling
struct Segments { let recap: (Double, Double)?; let intro: (Double, Double)?; let credits: Double?; let post: Bool }

// ================= ZELFTEST (alleen testversie, alleen met TV_SELFTEST=1 in de simulator) =================
enum SelfTest {
    static let base = "https://raw.githubusercontent.com/Henri123455/tv-app/speler-test/selftest/"
    static var fails = 0
    static func log(_ s: String) { print("SELFTEST " + s); fflush(stdout); step("LOG " + s) }
    static func check(_ name: String, _ ok: Bool, _ detail: String = "") {
        if !ok { fails += 1 }
        log("CHECK \(ok ? "OK  " : "FAIL") \(name)\(detail.isEmpty ? "" : " - " + detail)")
    }
    static let dir = ProcessInfo.processInfo.environment["TV_DIR"] ?? NSTemporaryDirectory()
    static func step(_ s: String) {
        print("STEP:" + s); fflush(stdout)
        let f = dir + "/steps.txt"
        if let h = FileHandle(forWritingAtPath: f) { h.seekToEndOfFile(); h.write((s + "\n").data(using: .utf8)!); h.closeFile() } else { try? (s + "\n").write(toFile: f, atomically: false, encoding: .utf8) }
    }
    static func startIfWanted(from vcHost: @escaping () -> UIViewController?) {
        guard ProcessInfo.processInfo.environment["TV_SELFTEST"] == "1" else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 6) {
            guard let host = vcHost() else { log("geen hoofdscherm"); step("DONE"); return }
            VLCPlayerViewController.debugLog = { log("APP " + $0) }
            let vc = VLCPlayerViewController(url: URL(string: base + "bar.mp4")!, title: "Balktest", start: 0, live: false)
            vc.setExternal(["nl": URL(string: base + "bar.nl.srt")!])
            VLCPlayerViewController.current = vc
            vc.modalPresentationStyle = .fullScreen
            host.present(vc, animated: true)
            vc.selfTestRun()
        }
    }
}

extension VLCPlayerViewController {
    private func after(_ t: Double, _ f: @escaping () -> Void) { DispatchQueue.main.asyncAfter(deadline: .now() + t, execute: f) }
    private func state(_ s: String) {
        SelfTest.log("\(s): gen=\(barGen) streak=\(streak) last=\(lastBars ?? []) changes=\(cropChanges) speelt=\(player.isPlaying) size=\(player.videoSize) tijd=\(String(format: "%.1f", rawSeconds)) cropped=\(cropped) crop=\(crop) geo=\(appliedGeometry ?? "-") fill=\(fill) view=\(videoView.frame) scherm=\(view.bounds) sub=\(player.currentVideoSubTitleIndex)")
    }
    private func snap(_ i: Int) {
        let f = SelfTest.dir + "/shots/snap-\(i).png"
        player.saveVideoSnapshot(at: f, withWidth: 320, andHeight: 0)
        after(1.5) { [self] in
            let img = UIImage(contentsOfFile: f)?.cgImage
            let sz = img.map { "\($0.width)x\($0.height)" } ?? "nil"
            let bars = img.flatMap { Self.blackBars(in: $0) } ?? []
            SelfTest.log("snapshot \(i): bestaat=\(FileManager.default.fileExists(atPath: f)) img=\(sz) balken=\(bars)")
        }
    }
    func selfTestRun() {
        let T = SelfTest.self
        // Filmpje: 0-30 s zwarte balken boven/onder (70 px van 540), daarna volledig beeld. Ondertitel elke 3 s.
        after(4) { [self] in
            state("start"); T.step("SHOT 01-start-met-balk")
            T.check("opent met heel beeld (niet vullen)", !fill)
            let hit = view.hitTest(CGPoint(x: view.bounds.midX, y: view.bounds.midY * 0.6), with: nil)
            T.check("tik op beeld komt bij de speler (bediening)", hit != nil && !(hit!.isDescendant(of: videoView)), "\(type(of: hit as Any))")
            if controls.alpha > 0.5 { toggleControls() } // eerst verbergen (bij het starten staat de bediening open)
        }
        after(4.6) { [self] in toggleControls() }
        after(5.4) { [self] in T.check("bediening zichtbaar na tik", controls.alpha > 0.9, "alpha=\(controls.alpha)"); T.step("SHOT 01b-bediening") }
        for (i, t) in [8.0, 14, 20].enumerated() { after(t) { [self] in state("meting \(i)"); snap(i) } }
        after(22) { [self] in
            state("na meten")
            T.check("balk weggesneden", cropped && crop.top > 0.08, "crop=\(crop)")
            T.check("ondertitel aan", player.currentVideoSubTitleIndex >= 0, "\(player.currentVideoSubTitleIndex)")
            T.step("SHOT 02-balk-weg")
            setFill(true)
        }
        after(25) { [self] in state("vol scherm"); T.step("SHOT 03-vol-scherm"); setFill(false) }
        after(28) { [self] in state("terug"); T.step("SHOT 04-terug-passend") }
        after(45) { [self] in state("film zonder balk 1"); T.step("SHOT 05-balk-voorbij-nog-oud") }
        for t in [60.0, 70, 80, 90] { after(t) { [self] in state("wacht") } }
        after(98) { [self] in
            state("na balk weg")
            T.check("balk weer weg: hele beeld terug", !cropped || crop.top < 0.02, "crop=\(crop)")
            T.check("ondertitel nog aan", player.currentVideoSubTitleIndex >= 0)
            T.step("SHOT 06-hele-beeld-terug")
            setFill(true)
        }
        after(101) { [self] in state("vol scherm 2"); T.step("SHOT 07-vol-scherm-2"); setFill(false) }
        after(104) { [self] in
            state("einde"); T.step("SHOT 08-einde")
            T.log("KLAAR: \(T.fails) fout(en)"); T.step("DONE")
        }
    }
}
