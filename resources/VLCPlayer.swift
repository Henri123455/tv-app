import UIKit
import AVFoundation
import AVKit
import Capacitor
import GoogleCast
import VLCKit

// ---- VLC 4: de oude manier van sporen kiezen (nummers) nagebootst met de nieuwe sporenlijst ----
// Elk spoor krijgt een vast nummer op basis van zijn id, zodat een later toegevoegde ondertitel de rest niet verschuift.
private var vlcIds: [String: Int32] = [:]
private func vlcId(_ t: VLCMediaPlayer.Track) -> Int32 {
    if let i = vlcIds[t.trackId] { return i }
    let i = Int32(vlcIds.count); vlcIds[t.trackId] = i; return i
}
private func vlcLabel(_ t: VLCMediaPlayer.Track) -> String { "\(t.trackName) [\(t.language ?? "")]" }
extension VLCMediaPlayer {
    var videoSubTitlesIndexes: [NSNumber] { [NSNumber(value: -1)] + textTracks.map { NSNumber(value: vlcId($0)) } }
    var videoSubTitlesNames: [String] { ["Disable"] + textTracks.map(vlcLabel) }
    var currentVideoSubTitleIndex: Int32 {
        get { textTracks.first(where: { $0.isSelected }).map(vlcId) ?? -1 }
        set { if let t = textTracks.first(where: { vlcId($0) == newValue }) { t.isSelectedExclusively = true } else { deselectAllTextTracks() } }
    }
    var audioTrackIndexes: [NSNumber] { audioTracks.map { NSNumber(value: vlcId($0)) } }
    var audioTrackNames: [String] { audioTracks.map(vlcLabel) }
    var currentAudioTrackIndex: Int32 {
        get { audioTracks.first(where: { $0.isSelected }).map(vlcId) ?? -1 }
        set { audioTracks.first(where: { vlcId($0) == newValue })?.isSelectedExclusively = true }
    }
}

// ---- Beeld-in-beeld (VLC 4): het beeldvlak meldt zich bij VLC aan als geschikt voor beeld-in-beeld.
// Veeg je naar je beginscherm terwijl er iets speelt, dan gaat het beeld vanzelf zweven (iOS doet dat zelf).
final class PipVideoView: UIView, VLCPictureInPictureDrawable {
    weak var owner: VLCPlayerViewController?
    func mediaController() -> VLCPictureInPictureMediaControlling! { owner?.pipBridge }
    func pictureInPictureReady() -> ((VLCPictureInPictureWindowControlling?) -> Void)! {
        return { [weak self] ctl in
            DispatchQueue.main.async { self?.owner?.pipReady(ctl) }
        }
    }
}
final class PipBridge: NSObject, VLCPictureInPictureMediaControlling {
    weak var player: VLCMediaPlayer?
    weak var owner: VLCPlayerViewController?
    func play() { DispatchQueue.main.async { self.owner?.pipPlay(true) } }
    func pause() { DispatchQueue.main.async { self.owner?.pipPlay(false) } }
    func seek(by offset: Int64, completion: (() -> Void)!) {
        guard let p = player, p.jump(withOffset: Int32(clamping: offset), completion: completion) else { completion?(); return }
    }
    func mediaLength() -> Int64 { owner?.pipLive == true ? 0 : Int64(player?.media?.length.intValue ?? 0) }
    func mediaTime() -> Int64 { Int64(player?.time.intValue ?? 0) }
    func isMediaSeekable() -> Bool { owner?.pipLive == true ? false : (player?.isSeekable ?? false) }
    func isMediaPlaying() -> Bool { player?.isPlaying ?? false }
}

// Ingebouwde VLC-speler (zoals in UHF): speelt ook .mkv/.avi, HEVC-zenders en streams met een verkeerd label af,
// die Apple's eigen speler weigert. Schermvullend en liggend, met eigen bediening.
// Vanuit de app: VLCPlayer.play({ url, title, start }) en de meldingen "exit"/"ended" met { currentTime }.
@objc(VLCPlayerPlugin)
public class VLCPlayerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "VLCPlayerPlugin"
    public let jsName = "VLCPlayer"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "play", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTabBar", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "switchTo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "subtitlePref", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSubs", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSegments", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setInfo", returnType: CAPPluginReturnPromise),
    ]

    // Regel onder de zendernaam (zoals op de pc): "Nu: programma · 20:00"
    @objc func setInfo(_ call: CAPPluginCall) {
        let sub = call.getString("sub") ?? ""
        DispatchQueue.main.async {
            if let vc = VLCPlayerViewController.current { vc.setInfo(sub) } else { VLCPlayerViewController.pendingSub = sub }
            call.resolve()
        }
    }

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

    override public func load() {
        VLCLibrary.sharedEventsConfiguration = VLCEventsLegacyConfiguration()
        SelfTest.startIfWanted { [weak self] in self?.bridge?.viewController }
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
            VLCPlayerViewController.pendingSub = ""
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
    static var pendingSub = ""
    static var lastSegs: (run: Int, segs: Segments)?
    var playRun = 0

    // ---- Ondertitels van internet: alleen als de film zelf geen ondertitel in die taal heeft ----
    private var external: [String: URL] = [:]
    private var externalIdx: [String: Int32] = [:]
    private var externalLoading = Set<String>()
    func setExternal(_ subs: [String: URL]) {
        external = subs
        if player.time.intValue > 800 { applySubtitles() }
    }
    private func subIndexes() -> [Int32] { ((player.videoSubTitlesIndexes as? [NSNumber]) ?? []).map { $0.int32Value } }
    // Toevoegen aan VLC; welk nummer de nieuwe ondertitel krijgt, zien we pas even later
    private func loadExternal(_ lang: String) {
        guard let u = external[lang], externalIdx[lang] == nil, !externalLoading.contains(lang) else { return }
        externalLoading.insert(lang)
        let before = Set(subIndexes())
        let ext = ["srt", "vtt", "ass", "ssa", "sub"].contains(u.pathExtension.lowercased()) ? u.pathExtension.lowercased() : "srt"
        URLSession.shared.downloadTask(with: u) { [weak self] tmp, _, _ in
            let dst = FileManager.default.temporaryDirectory.appendingPathComponent("tv-sub-\(lang)-\(UUID().uuidString).\(ext)")
            let ok = tmp.map { (try? FileManager.default.moveItem(at: $0, to: dst)) != nil } ?? false
            DispatchQueue.main.async {
                guard let self = self, !self.finished else { return }
                guard ok else { self.externalLoading.remove(lang); return }
                _ = self.player.addPlaybackSlave(dst, type: .subtitle, enforce: true)
                self.pollExternal(lang, before)
            }
        }.resume()
    }
    private func pollExternal(_ lang: String, _ before: Set<Int32>) {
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
    private let subLabel = UILabel()       // "Nu: programma" (live)
    private let qualityLabel = UILabel()   // "1080p · 50 fps" rechtsboven
    private let topShade = CAGradientLayer(), bottomShade = CAGradientLayer()
    private let prevCh = UIButton(type: .system), nextCh = UIButton(type: .system)
    private let settingsButton = UIButton(type: .system)
    func setInfo(_ s: String) { subLabel.text = s; subLabel.isHidden = s.isEmpty }
    // Rond glazen knopje (zoals op de pc)
    private func glass(_ v: UIView, _ d: CGFloat = 44) {
        v.backgroundColor = UIColor(white: 1, alpha: 0.16)
        v.layer.cornerRadius = d / 2
        v.layer.borderWidth = 0.5
        v.layer.borderColor = UIColor(white: 1, alpha: 0.22).cgColor
    }
    private func updateQuality() {
        guard let v = (player.videoTracks.first(where: { $0.isSelected }) ?? player.videoTracks.first)?.video, v.height > 0 else { qualityLabel.isHidden = true; return }
        let h = Int(v.height), fr = Double(v.frameRate), fd = Double(v.frameRateDenominator)
        let fps = fr > 0 && fd > 0 ? Int((fr / fd).rounded()) : 0
        let res = h >= 2000 ? "4K" : h >= 1000 ? "1080p" : h >= 700 ? "720p" : "\(h)p"
        qualityLabel.text = fps > 0 ? "  \(res) · \(fps) fps  " : "  \(res)  "
        qualityLabel.isHidden = false
    }
    @objc private func zapPrev() { guard !casting else { return }; onZap?(-1) }
    @objc private func zapNext() { guard !casting else { return }; onZap?(1) }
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
        setInfo("")
        qualityLabel.isHidden = true
        showHint(title)
        everPlayed = false; startChecked = false; subsApplied = false; lastBars = nil; audioChecked = false
        if cropped { player.setCropRatioWithNumerator(0, denominator: 0); cropped = false; crop = (0, 0, 0, 0) }
        spinner.startAnimating()
        guard let media = VLCMedia(url: newURL) else { return }
        media.addOption(":network-caching=\(Self.liveCaching)")
        Self.audioOptions(media)
        media.addOption(":adaptive-logic=highest")
        ignoreStopUntil = Date().addingTimeInterval(3)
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
    // Live zo live mogelijk zonder haperen (Henri, 2026-12-13). Telefoon: snel beeld (2 s voorraad, dus vlot zappen),
    // dan ongemerkt 4% langzamer tot er 4 s voorraad is (veilig), daarna ongemerkt 4% sneller terug richting 2 s zolang
    // het stabiel loopt. Stond het beeld even stil, dan gaat de ondergrens omhoog en bouwt hij ongemerkt weer bij; die
    // ondergrens geldt de rest van die zender. Nooit opnieuw verbinden of springen; elke zender begint opnieuw.
    static let liveCaching = 2000
    static let liveSafe = 4.0
    private var stallTimer: Timer?
    private var stallLastT: Int32 = -1
    private var stallSecs = 0
    private var stallPlayed = 0
    // Voorraad schatten: begonnen met liveCaching; elke seconde die sneller dan echt is afgespeeld gaat ervan af,
    // elke seconde stilstand komt erbij
    private var lcWall0 = Date(), lcMedia0: Int32 = 0, lcStarted = false
    private var lcGoal = 4.0, lcFloor = 2.0, lcChanged = Date(), lcRate: Float = 1
    private func resetLiveCtl() {
        lcStarted = false; lcGoal = Self.liveSafe; lcFloor = 2; lcChanged = Date()
        if lcRate != 1 { lcRate = 1; player.rate = 1 }
    }
    private func watchStalls() {
        guard live else { return }
        resetLiveCtl()
        stallTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] t in
            guard let self = self, !self.finished else { t.invalidate(); return }
            self.stallTick()
        }
    }
    private func stallTick() {
        // Alleen tijdens gewoon live kijken: niet net gestart/gewisseld, niet zelf gepauzeerd, niet op de tv
        guard everPlayed, !casting, pausedAt == nil, Date() > ignoreStopUntil.addingTimeInterval(3) else {
            stallSecs = 0; stallLastT = -1; stallPlayed = 0
            if lcStarted { resetLiveCtl() } // nieuwe zender of opnieuw verbonden: opnieuw beginnen
            return
        }
        let now = player.time.intValue
        if now != stallLastT { stallLastT = now; stallSecs = 0; stallPlayed += 1 } else { stallSecs += 1 }
        if !lcStarted { lcStarted = true; lcWall0 = Date(); lcMedia0 = now; return }
        let drift = Double(now - lcMedia0) / 1000 - Date().timeIntervalSince(lcWall0)
        let buf = Double(Self.liveCaching) / 1000 - drift
        if stallSecs >= 1 && stallPlayed >= 8 {
            // Krap geweest: ondergrens omhoog (deze zender niet meer zo kort) en doel erboven
            if stallSecs == 1 { lcFloor = min(9, max(lcFloor, lcGoal - 1) + 1.5); lcGoal = max(lcGoal, lcFloor + 1); lcChanged = Date() }
            return
        }
        // Pas dichter naar live als de voorraad het doel echt gehaald heeft (eerst veilig, dan korter)
        if abs(buf - lcGoal) <= 0.4, Date().timeIntervalSince(lcChanged) > 20, lcGoal > lcFloor { lcGoal = max(lcFloor, lcGoal - 0.5); lcChanged = Date() }
        let r: Float = buf > lcGoal + 0.4 ? 1.04 : buf < lcGoal - 0.4 ? 0.96 : 1
        if r != lcRate { lcRate = r; player.rate = r }
    }
    // Geluid: Dolby (AC-3/E-AC-3) zonder "nachtstand"-compressie, zodat het voller en levendiger klinkt
    static func audioOptions(_ m: VLCMedia) {
        m.addOption(":avcodec-options={drc_scale=0}")
        m.addOption(":http-reconnect")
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
        "--sub-margin=4",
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
    private let videoView = PipVideoView()
    lazy var pipBridge: PipBridge = { let b = PipBridge(); b.player = player; b.owner = self; return b }()
    private var pipCtl: VLCPictureInPictureWindowControlling?
    private var pipActive = false
    var pipLive: Bool { live }
    func pipReady(_ ctl: VLCPictureInPictureWindowControlling?) {
        pipCtl = ctl
        ctl?.stateChangeEventHandler = { [weak self] started in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.pipActive = started
                // Zwevend venster dicht (kruisje) terwijl de app op de achtergrond is: stoppen en het scherm vrijgeven.
                // Op het pijltje (terug naar de app) gaat hij gewoon verder in de speler.
                if !started {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
                        guard let self = self, !self.pipActive, !self.finished, UIApplication.shared.applicationState == .background else { return }
                        self.finish(ended: false, user: true)
                    }
                }
            }
        }
    }
    func pipPlay(_ on: Bool) {
        guard !finished else { return }
        if on { resumePlayback() } else { pausePlayback() }
        pipCtl?.invalidatePlaybackState()
    }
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
    var isFinished: Bool { finished } // voor de zelftest
    var testMediaMs: Int32 { player.time.intValue }
    var testRate: Float { lcRate }
    var testPlaying: Bool { player.isPlaying }
    func testForceGoal(_ g: Double) { lcFloor = min(lcFloor, g); lcGoal = g }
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
        videoView.owner = self
        videoView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(videoView)

        controls.frame = view.bounds
        controls.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        controls.backgroundColor = .clear
        for (l, down) in [(topShade, true), (bottomShade, false)] {
            let c = [UIColor.black.withAlphaComponent(0.7).cgColor, UIColor.black.withAlphaComponent(0).cgColor]
            l.colors = down ? c : c.reversed()
            controls.layer.insertSublayer(l, at: 0)
        }
        view.addSubview(controls)

        let close = symbolButton("chevron.left", size: 18, action: #selector(closeTapped))
        glass(close)
        let back = symbolButton("gobackward.10", size: 28, action: #selector(back10))
        let fwd = symbolButton("goforward.10", size: 28, action: #selector(forward10))
        setPlayIcon(playing: true)
        playButton.tintColor = .white
        playButton.addTarget(self, action: #selector(togglePlay), for: .touchUpInside)

        let title = titleLabel
        title.text = titleText
        title.textColor = .white
        title.font = .boldSystemFont(ofSize: 17)
        subLabel.textColor = UIColor(white: 1, alpha: 0.75)
        subLabel.font = .systemFont(ofSize: 12, weight: .medium)
        setInfo(Self.pendingSub)
        let titleStack = UIStackView(arrangedSubviews: [title, subLabel])
        titleStack.axis = .vertical
        titleStack.spacing = 1
        qualityLabel.textColor = .white
        qualityLabel.font = .systemFont(ofSize: 12, weight: .bold)
        qualityLabel.backgroundColor = UIColor(white: 1, alpha: 0.16)
        qualityLabel.layer.cornerRadius = 12
        qualityLabel.clipsToBounds = true
        qualityLabel.isHidden = true
        for (b, name, sel) in [(prevCh, "backward.end.fill", #selector(zapPrev)), (nextCh, "forward.end.fill", #selector(zapNext))] {
            b.setImage(UIImage(systemName: name, withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold)), for: .normal)
            b.tintColor = .white
            b.addTarget(self, action: sel, for: .touchUpInside)
            glass(b)
            b.isHidden = !live
        }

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
        let pipButton = symbolButton("pip.enter", size: 17, action: #selector(pipTapped))
        for v in [pipButton, settingsButton, subsButton, airplayButton, castSlot] as [UIView] { glass(v) }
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
        for v in [close, back, fwd, playButton, titleStack, qualityLabel, prevCh, nextCh, timeLabel, slider, subsButton, airplay, airplayButton, pipButton, settingsButton] as [UIView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            controls.addSubview(v)
        }
        spinner.translatesAutoresizingMaskIntoConstraints = false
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
            titleStack.leadingAnchor.constraint(equalTo: close.trailingAnchor, constant: 12),
            titleStack.centerYAnchor.constraint(equalTo: close.centerYAnchor),
            titleStack.trailingAnchor.constraint(lessThanOrEqualTo: qualityLabel.leadingAnchor, constant: -12),
            qualityLabel.trailingAnchor.constraint(equalTo: castSlot.leadingAnchor, constant: -8),
            qualityLabel.centerYAnchor.constraint(equalTo: close.centerYAnchor),
            qualityLabel.heightAnchor.constraint(equalToConstant: 24),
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
            back.centerYAnchor.constraint(equalTo: playButton.centerYAnchor),
            back.trailingAnchor.constraint(equalTo: playButton.leadingAnchor, constant: -64),
            fwd.centerYAnchor.constraint(equalTo: playButton.centerYAnchor),
            fwd.leadingAnchor.constraint(equalTo: playButton.trailingAnchor, constant: 64),
            slider.leadingAnchor.constraint(equalTo: g.leadingAnchor, constant: 20),
            slider.bottomAnchor.constraint(equalTo: g.bottomAnchor, constant: -16),
            spinner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: view.centerYAnchor),
        ])
        if live {
            // Live (zoals op de pc): linksonder vorige zender, pauze, volgende zender en het rode LIVE-label
            glass(playButton, 52)
            NSLayoutConstraint.activate([
                prevCh.leadingAnchor.constraint(equalTo: g.leadingAnchor, constant: 16),
                prevCh.bottomAnchor.constraint(equalTo: g.bottomAnchor, constant: -14),
                prevCh.widthAnchor.constraint(equalToConstant: 44),
                prevCh.heightAnchor.constraint(equalToConstant: 44),
                playButton.leadingAnchor.constraint(equalTo: prevCh.trailingAnchor, constant: 10),
                playButton.centerYAnchor.constraint(equalTo: prevCh.centerYAnchor),
                playButton.widthAnchor.constraint(equalToConstant: 52),
                playButton.heightAnchor.constraint(equalToConstant: 52),
                nextCh.leadingAnchor.constraint(equalTo: playButton.trailingAnchor, constant: 10),
                nextCh.centerYAnchor.constraint(equalTo: prevCh.centerYAnchor),
                nextCh.widthAnchor.constraint(equalToConstant: 44),
                nextCh.heightAnchor.constraint(equalToConstant: 44),
                timeLabel.leadingAnchor.constraint(equalTo: nextCh.trailingAnchor, constant: 14),
                timeLabel.centerYAnchor.constraint(equalTo: prevCh.centerYAnchor),
                timeLabel.heightAnchor.constraint(equalToConstant: 24),
                slider.trailingAnchor.constraint(equalTo: g.trailingAnchor, constant: -20),
            ])
        } else {
            NSLayoutConstraint.activate([
                playButton.centerXAnchor.constraint(equalTo: controls.centerXAnchor),
                playButton.centerYAnchor.constraint(equalTo: controls.centerYAnchor),
                slider.trailingAnchor.constraint(equalTo: timeLabel.leadingAnchor, constant: -12),
                timeLabel.trailingAnchor.constraint(equalTo: g.trailingAnchor, constant: -20),
                timeLabel.centerYAnchor.constraint(equalTo: slider.centerYAnchor),
            ])
        }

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
        videoView.addGestureRecognizer(tap)
        let tap2 = UITapGestureRecognizer(target: self, action: #selector(toggleControls))
        tap2.cancelsTouchesInView = false
        tap2.require(toFail: double)
        tap2.delegate = self
        controls.addGestureRecognizer(tap2)

        let media = VLCMedia(url: url)!
        media.addOption(":network-caching=\(live ? Self.liveCaching : 2000)")
        Self.audioOptions(media)
        // Bij afspeellijsten met meerdere kwaliteiten (o.a. "HQ"-films): altijd de hoogste, het originele beeld
        media.addOption(":adaptive-logic=highest")
        media.addOption(":adaptive-maxwidth=3840")
        if start > 1 { media.addOption(":start-time=\(Int(start))") }
        player.media = media
        player.drawable = videoView
        watchStalls()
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
        let w = view.bounds.width, h = view.bounds.height
        CATransaction.begin(); CATransaction.setDisableActions(true)
        topShade.frame = CGRect(x: 0, y: 0, width: w, height: min(150, h * 0.4))
        bottomShade.frame = CGRect(x: 0, y: h - min(170, h * 0.45), width: w, height: min(170, h * 0.45))
        CATransaction.commit()
        fitVideo()
    }

    private func fitVideo() {
        let b = view.bounds
        var size = player.videoSize
        if let v = (player.videoTracks.first(where: { $0.isSelected }) ?? player.videoTracks.first)?.video, v.width > 0, v.height > 0 {
            // Anamorfe films (bijv. DVD's): pixelverhouding meenemen
            let num = Double(v.sourceAspectRatio), den = Double(v.sourceAspectRatioDenominator)
            size = CGSize(width: Double(v.width) * (num > 0 && den > 0 ? num / den : 1), height: Double(v.height))
        }
        // Zwarte balken die in de film zelf zitten zijn weggeknipt: dan telt alleen het echte beeld
        size = CGSize(width: size.width * (1 - crop.left - crop.right), height: size.height * (1 - crop.top - crop.bottom))
        guard size.width > 0, size.height > 0, b.width > 0, b.height > 0 else { videoView.frame = b; return }
        // "Vullen" (knijpen of dubbeltikken): het beeld vult het hele scherm, randjes vallen weg.
        // Handig bij films met zwarte balken in het beeld zelf.
        let scale = fill ? max(b.width / size.width, b.height / size.height) : min(b.width / size.width, b.height / size.height)
        let w = (size.width * scale).rounded(), h = (size.height * scale).rounded()
        let f = CGRect(x: ((b.width - w) / 2).rounded(), y: ((b.height - h) / 2).rounded(), width: w, height: h)
        guard videoView.frame != f else { return }
        videoView.frame = f
        player.videoAspectRatio = nil
        player.scaleFactor = 0
    }

    // ---- Zwarte balken in het beeld zelf automatisch wegknippen ----
    // Sommige films hebben de zwarte balken "ingebakken" (bijv. een brede film in een 16:9-beeld). Op het bredere
    // iPhone-scherm kwam er dan ook nog zwart links en rechts bij. De speler meet een paar keer (momentopnames)
    // waar het beeld echt zwart is; alleen als twee metingen overeenkomen (een donkere scène telt niet) wordt
    // het weggeknipt, in VLC zelf, zodat de ondertitels gewoon in beeld blijven.
    private var crop: (top: CGFloat, bottom: CGFloat, left: CGFloat, right: CGFloat) = (0, 0, 0, 0)
    private var lastBars: [CGFloat]?
    private var cropped = false

    private func scheduleBarChecks() {
        for t in [12.0, 30.0, 60.0, 120.0] {
            DispatchQueue.main.asyncAfter(deadline: .now() + t) { [weak self] in self?.detectBars() }
        }
    }

    private func detectBars() {
        guard !finished, player.isPlaying, !cropped else { return }
        let file = NSTemporaryDirectory() + "tv-snap-\(UUID().uuidString).png"
        player.saveVideoSnapshot(at: file, withWidth: 0, andHeight: 0)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            defer { try? FileManager.default.removeItem(atPath: file) }
            guard let self = self, !self.finished, let img = UIImage(contentsOfFile: file)?.cgImage,
                  let bars = Self.blackBars(in: img) else { return }
            if let prev = self.lastBars, zip(prev, bars).allSatisfy({ abs($0 - $1) < 0.015 }), bars.contains(where: { $0 > 0.03 }) {
                self.applyCrop(bars, width: img.width, height: img.height)
            }
            self.lastBars = bars
        }
    }

    private func applyCrop(_ bars: [CGFloat], width: Int, height: Int) {
        let t = bars[0], l = bars[1]
        let cw = Int((CGFloat(width) * (1 - 2 * l)).rounded()) & ~1, ch = Int((CGFloat(height) * (1 - 2 * t)).rounded()) & ~1
        let cx = Int((CGFloat(width) * l).rounded()), cy = Int((CGFloat(height) * t).rounded())
        guard cw > width / 3, ch > height / 3 else { return }
        _ = (cx, cy); player.setCropRatioWithNumerator(UInt32(cw), denominator: UInt32(ch))
        crop = (t, t, l, l)
        cropped = true
        videoView.frame = .zero // opnieuw passend maken
        UIView.animate(withDuration: 0.3) { self.fitVideo() }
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
        let rowBlack = { (y: Int) -> Bool in (0..<w).allSatisfy { luma($0, y) < 26 } }
        let colBlack = { (x: Int) -> Bool in (0..<h).allSatisfy { luma(x, $0) < 26 } }
        if rowBlack(h / 2) || colBlack(w / 2) { return nil } // middenin zwart: donkere scène, niet meten
        var top = 0; while top < h / 3 && rowBlack(top) { top += 1 }
        var bottom = 0; while bottom < h / 3 && rowBlack(h - 1 - bottom) { bottom += 1 }
        var left = 0; while left < w / 3 && colBlack(left) { left += 1 }
        var right = 0; while right < w / 3 && colBlack(w - 1 - right) { right += 1 }
        // Een randje van 1 rij is geen balk; ietsje marge houden zodat er niets van het echte beeld af gaat
        let tb = max(0, CGFloat(min(top, bottom)) - 1) / CGFloat(h), lr = max(0, CGFloat(min(left, right)) - 1) / CGFloat(w)
        return [tb, lr]
    }

    private static let fillKey = "tvVideoFill"
    private var fill = UserDefaults.standard.bool(forKey: VLCPlayerViewController.fillKey)
    private let hint = UILabel()

    private func setFill(_ on: Bool) {
        guard on != fill else { return }
        fill = on
        UserDefaults.standard.set(on, forKey: Self.fillKey)
        UIView.animate(withDuration: 0.25) { self.fitVideo() }
        hint.text = on ? "  Beeld vullen  " : "  Heel beeld  "
        hint.alpha = 1
        UIView.animate(withDuration: 0.4, delay: 1.0, options: []) { self.hint.alpha = 0 }
    }
    @objc private func pinched(_ g: UIPinchGestureRecognizer) {
        if g.state == .ended { setFill(g.scale > 1) }
    }
    @objc private func doubleTapped() { setFill(!fill) }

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
        playButton.setImage(UIImage(systemName: playing ? "pause.fill" : "play.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: live ? 20 : 44, weight: .semibold)), for: .normal)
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
        player.pause(); setPlayIcon(playing: false); pausedAt = Date()
        if !live && everPlayed { onProgress?(seconds, length) }
    }
    private func resumePlayback() {
        try? AVAudioSession.sharedInstance().setActive(true)
        setPlayIcon(playing: true)
        let paused = pausedAt.map { Date().timeIntervalSince($0) } ?? 0
        pausedAt = nil
        if live, paused > 1.5, let u = player.media?.url {
            spinner.startAnimating()
            guard let media = VLCMedia(url: u) else { return }
            media.addOption(":network-caching=\(Self.liveCaching)")
            media.addOption(":adaptive-logic=highest")
            Self.audioOptions(media)
            audioChecked = false
            ignoreStopUntil = Date().addingTimeInterval(3)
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
                self.wasPlayingBeforeInterruption = self.player.isPlaying || self.player.state == .opening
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
        if len > 0 { seek(to: Double(slider.value) * len) } else { player.position = Double(slider.value) }
        scheduleHide()
    }
    @objc private func closeTapped() { finish(ended: false, user: true) }
    @objc private func pipTapped() {
        guard !finished else { return }
        if let c = pipCtl { c.startPictureInPicture(); return }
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
        if pipActive { return }
        if pipCtl == nil || !AVPictureInPictureController.isPictureInPictureSupported() { finish(ended: false, user: true); return }
        // Beeld-in-beeld start soms net na dit moment: heel even wachten
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
            guard let self = self, !self.pipActive, !self.finished, UIApplication.shared.applicationState == .background else { return }
            self.finish(ended: false, user: true)
        }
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
        if pipActive { pipCtl?.stopPictureInPicture() }
        hideTimer?.invalidate()
        sleepTimer?.invalidate()
        thumbs?.stop(); thumbs = nil
        let t = everPlayed ? seconds : 0
        let len = length
        player.stop()
        closeQuickly { [weak self] in self?.onExit?(t, ended, len, user) }
    }

    private var ignoreStopUntil = Date.distantPast
    func mediaPlayerStateChanged(_ newState: VLCMediaPlayerState) {
        switch newState {
        case .opening: if !player.isPlaying { spinner.startAnimating() }
        case .playing: spinner.stopAnimating(); everPlayed = true; fitVideo(); updateQuality()
        case .stopped where casting, .error where casting:
            break // speelt op de tv: de (gepauzeerde) telefoon-stream mag wegvallen
        case .stopped where Date() < ignoreStopUntil:
            break // wij wisselden zelf van zender/bron: de oude stopt, dat is geen einde
        case .stopped:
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
        if (!subsApplied || count != subsSeen) && player.time.intValue > 800 {
            subsApplied = true; subsSeen = count
            applySubtitles()
        }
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
            self?.player.currentVideoSubTitleIndex = -1
            self?.buildSubtitleMenu(choices)
        }]
        for c in choices {
            actions.append(UIAction(title: c.name, state: current == c.index ? .on : .off) { [weak self] _ in
                UserDefaults.standard.set(c.lang, forKey: Self.prefKey)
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
        if !everPlayed || videoView.frame == view.bounds { fitVideo() }
        // Verder kijken: sommige streams negeren de starttijd, dan zelf naar die plek springen
        if let tgt = seekTarget {
            // Pas loslaten als VLC bij het doel is (of na 8 s, dan is er iets anders aan de hand)
            if abs(rawSeconds - tgt) < 2.5 || Date().timeIntervalSince(seekAt) > 8 { seekTarget = nil } else { return }
        }
        if !startChecked && rawSeconds > 0.5 {
            startChecked = true
            if start > 30 && rawSeconds < start - 10 { seek(to: start); return }
        }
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
            let th = VLCMediaThumbnailer(media: VLCMedia(url: url)!, andDelegate: self)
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

// ================= ZELFTEST (alleen in de testversie, alleen met TV_SELFTEST=1 in de simulator) =================
// Speelt eigen testfilmpjes af (geen aanbieder) en controleert de speler stap voor stap.
// Regels "STEP:" zijn seintjes voor de bouwmachine (schermafbeelding maken, naar beginscherm, terug naar de app).
enum SelfTest {
    static let base = "https://raw.githubusercontent.com/Henri123455/tv-app/vlc4-test/selftest/"
    static var fails = 0
    static func log(_ s: String) { print("SELFTEST " + s); fflush(stdout) }
    static func check(_ name: String, _ ok: Bool, _ detail: String = "") {
        if !ok { fails += 1 }
        log("CHECK \(ok ? "OK  " : "FAIL") \(name)\(detail.isEmpty ? "" : " — " + detail)")
    }
    static func step(_ s: String) { print("STEP:" + s); fflush(stdout) }
    static var exits: [(Double, Bool, Bool)] = []

    static func startIfWanted(from vcHost: @escaping () -> UIViewController?) {
        guard ProcessInfo.processInfo.environment["TV_SELFTEST"] == "1" else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 6) {
            guard let host = vcHost() else { log("geen hoofdscherm"); step("DONE"); return }
            let vc = VLCPlayerViewController(url: URL(string: base + "film.mkv")!, title: "Testfilm", start: 0, live: false)
            vc.series = true
            vc.nextTitle = "Aflevering 2"
            vc.onExit = { t, ended, len, user in exits.append((t, ended, user)); log("onExit t=\(Int(t)) ended=\(ended) user=\(user) len=\(Int(len))") }
            vc.setSegments(Segments(recap: nil, intro: (5, 15), credits: 80, post: false))
            VLCPlayerViewController.current = vc
            vc.modalPresentationStyle = .fullScreen
            host.present(vc, animated: true)
            vc.selfTestRun()
        }
    }
}

extension VLCPlayerViewController {
    private func after(_ t: Double, _ f: @escaping () -> Void) { DispatchQueue.main.asyncAfter(deadline: .now() + t, execute: f) }
    private func curSubName() -> String {
        let idx = player.currentVideoSubTitleIndex
        guard idx >= 0, let i = player.videoSubTitlesIndexes.firstIndex(where: { $0.int32Value == idx }) else { return "uit" }
        return player.videoSubTitlesNames[i]
    }
    private func curAudioName() -> String {
        let idx = player.currentAudioTrackIndex
        guard let i = player.audioTrackIndexes.firstIndex(where: { $0.int32Value == idx }) else { return "?" }
        return player.audioTrackNames[i]
    }
    func selfTestRun() {
        let T = SelfTest.self
        T.log("start: film.mkv (2 geluidssporen, 3 ondertitels, zwarte balken)")
        after(9) { [self] in
            T.check("film speelt", everPlayed && rawSeconds > 2, "tijd \(String(format: "%.1f", rawSeconds)) s")
            T.check("geen spinner meer", !spinner.isAnimating)
            T.log("ondertitels: \(player.videoSubTitlesNames)")
            T.log("geluid: \(player.audioTrackNames)")
            T.check("Nederlandse ondertitel aan (niet forced)", curSubName().contains("Nederlands") && !curSubName().contains("Forced"), curSubName())
            T.check("geluid zonder audiodescriptie", !curAudioName().contains("Description"), curAudioName())
            T.check("knop Intro overslaan zichtbaar", !introButton.isHidden, introButton.title(for: .normal) ?? "")
            T.check("beeld past in scherm", videoView.frame.width > 0 && videoView.frame.height > 0, "\(videoView.frame)")
            if AVPictureInPictureController.isPictureInPictureSupported() { T.check("beeld-in-beeld klaar (VLC 4)", pipCtl != nil) }
            else { T.log("INFO beeld-in-beeld kan deze simulator niet (op een echte iPhone wel); VLC meldde zich wel aan") }
            T.step("SHOT 1-film-intro")
            skipIntro()
        }
        after(13) { [self] in
            T.check("intro overgeslagen", rawSeconds >= 14.5 && rawSeconds < 22, "tijd \(String(format: "%.1f", rawSeconds))")
            T.check("knop weg na overslaan", introButton.isHidden)
            T.step("SHOT 2-na-intro")
            seek(to: 40)
        }
        after(17) { [self] in
            T.check("doorspoelen naar 40 s", rawSeconds >= 39 && rawSeconds < 46, "tijd \(String(format: "%.1f", rawSeconds))")
            pausePlayback()
        }
        after(19) { [self] in
            let t = rawSeconds
            T.check("pauze", !player.isPlaying, "isPlaying=\(player.isPlaying)")
            after(1.5) { [self] in T.check("tijd staat stil in pauze", abs(rawSeconds - t) < 0.3, "\(t) -> \(rawSeconds)") }
        }
        after(22) { [self] in resumePlayback() }
        after(25) { [self] in
            T.check("verder na pauze", player.isPlaying && rawSeconds > 41, "tijd \(String(format: "%.1f", rawSeconds))")
            T.step("SHOT 3-na-pauze")
        }
        // Zwarte balken worden gemeten na 12 en 30 s speeltijd van de speler
        after(36) { [self] in
            T.check("zwarte balken weggeknipt", cropped, "crop=\(crop)")
            T.step("SHOT 4-balken")
            T.check("nog niet gestopt", !finished)
            T.check("subtitel nog Nederlands na doorspoelen", curSubName().contains("Nederlands"), curSubName())
            // Aftiteling bij 80 s: aftellen naar volgende aflevering
            seek(to: 79)
        }
        after(41) { [self] in
            T.check("knop Volgende aflevering bij aftiteling", !nextButton.isHidden, nextButton.title(for: .normal) ?? "")
            T.step("SHOT 7-volgende")
            nextCancelled = true; nextButton.isHidden = true
            // Zappen naar een "zender" (ander bestand) in dezelfde speler
            setExternal(["nl": URL(string: SelfTest.base + "ext.srt")!])
            switchTo(url: URL(string: SelfTest.base + "zender.ts")!, title: "Testzender")
        }
        after(48) { [self] in
            T.check("zappen: niet gestopt", !finished, "exits=\(SelfTest.exits.count)")
            T.check("zappen: nieuwe zender speelt", player.isPlaying && everPlayed, "tijd \(String(format: "%.1f", rawSeconds))")
            T.step("SHOT 8-zender")
        }
        after(60) { [self] in
            T.log("ondertitels zender: \(player.videoSubTitlesNames)")
            T.check("ondertitel van internet geladen", curSubName() != "uit", curSubName())
            T.step("SHOT 9-internet-ondertitel")
            // Einde van een film: terug naar de testfilm, vlak voor het einde
            switchTo(url: URL(string: SelfTest.base + "film.mkv")!, title: "Testfilm einde")
        }
        after(68) { [self] in seek(to: 84) }
        after(74) { [self] in T.log("voor einde: tijd \(String(format: "%.1f", rawSeconds)) speelt=\(player.isPlaying) state=\(player.state.rawValue)") }
        after(84) { [self] in
            T.check("einde: speler sluit", finished, "exits=\(SelfTest.exits.map { "\(Int($0.0))/\($0.1)" })")
            T.check("einde gemeld als afgelopen", SelfTest.exits.last?.1 == true)
            SelfTest.homeTest(host: presentingViewController ?? UIApplication.shared.windows.first?.rootViewController)
        }
    }
}

extension SelfTest {
    // Nieuwe speler (live zender), dan naar het beginscherm vegen en terugkomen
    static func homeTest(host: UIViewController?) {
        guard let host = host else { log("geen hoofdscherm voor wegveeg-test"); step("DONE"); return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
            let vc = VLCPlayerViewController(url: URL(string: base + "zender.ts")!, title: "Wegveegtest", start: 0, live: true)
            vc.onExit = { t, ended, len, user in exits.append((t, ended, user)); log("onExit t=\(Int(t)) ended=\(ended) user=\(user)") }
            VLCPlayerViewController.current = vc
            vc.modalPresentationStyle = .fullScreen
            host.present(vc, animated: true)
            let before = exits.count
            // Live-regelaar: eerst ongemerkt langzamer (voorraad opbouwen), dan sneller (dichter naar live), zonder haperen
            var m1: Int32 = 0, w1 = Date()
            DispatchQueue.main.asyncAfter(deadline: .now() + 12) { m1 = vc.testMediaMs; w1 = Date(); log("live: tempo \(vc.testRate)") }
            DispatchQueue.main.asyncAfter(deadline: .now() + 20) {
                let r = Double(vc.testMediaMs - m1) / 1000 / Date().timeIntervalSince(w1)
                check("live: ongemerkt langzamer om voorraad op te bouwen", vc.testRate == 0.96 && r > 0.9 && r < 0.995 && vc.testPlaying, "tempo \(vc.testRate), gemeten \(String(format: "%.3f", r))")
                vc.testForceGoal(0.5)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 22) { m1 = vc.testMediaMs; w1 = Date() }
            DispatchQueue.main.asyncAfter(deadline: .now() + 30) {
                let r = Double(vc.testMediaMs - m1) / 1000 / Date().timeIntervalSince(w1)
                check("live: ongemerkt sneller richting live, zonder haperen", vc.testRate == 1.04 && r > 1.005 && r < 1.09 && vc.testPlaying, "tempo \(vc.testRate), gemeten \(String(format: "%.3f", r))")
                step("SHOT 10-live"); step("GO_HOME")
            }
            // Niet op vaste tijden: de testmachine reageert soms seconden later. Wachten tot de app echt op de
            // achtergrond staat, en daarna tot hij echt weer terug is.
            let pip = AVPictureInPictureController.isPictureInPictureSupported()
            var done = false, wentBack = false, obs: [NSObjectProtocol] = []
            func end(_ why: String?) {
                guard !done else { return }; done = true
                obs.forEach { NotificationCenter.default.removeObserver($0) }
                if let why = why { check(why, false) }
                step("SHOT 11-terug")
                log("KLAAR: \(fails) fout(en)")
                step("DONE")
            }
            obs.append(NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
                guard !wentBack else { return }; wentBack = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                    if pip {
                        check("wegvegen: zwevend venster, speler loopt door", exits.count == before, "exits=\(exits.count - before)")
                    } else {
                        // Op de achtergrond stopt de speler meteen (verbinding dicht = scherm vrij); de melding aan de app
                        // volgt pas als de app weer voorgrond krijgt (iOS rondt het sluiten dan pas af)
                        check("wegvegen zonder beeld-in-beeld: speler stopt meteen (scherm vrij)", vc.isFinished, "gestopt=\(vc.isFinished)")
                    }
                    step("COME_BACK")
                }
            })
            obs.append(NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
                guard wentBack else { return }
                DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
                    guard !done else { return }
                    check("app leeft nog na terugkomen", UIApplication.shared.applicationState != .background, "state=\(UIApplication.shared.applicationState.rawValue)")
                    if !pip { check("na terugkomen: stoppen gemeld aan de app", exits.count == before + 1 && exits.last?.2 == true, "exits=\(exits.count - before)") }
                    end(nil)
                }
            })
            DispatchQueue.main.asyncAfter(deadline: .now() + 100) { end(wentBack ? "app kwam niet terug van het beginscherm" : "app ging niet naar het beginscherm") }
        }
    }
}
