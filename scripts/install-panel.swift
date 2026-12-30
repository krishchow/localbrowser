// The install panel for scripts/extension.sh.
//
// Chrome only loads an unpacked extension by hand. This panel makes that one drag: it floats at
// the bottom of the Chrome window, on whichever desktop and display that window is on, and holds
// a tile for the extension folder that can be dragged onto chrome://extensions. It watches the
// gateway and closes itself when the extension connects.
//
//   install-panel --folder <dist> --health <url> [--dev-mode on|off|unknown] [--prefs <Chrome Preferences file>] [--timeout 600]
//   install-panel --folder <dist> --health <url> --snapshot out.png   (renders the card, no window)
//
// Exit: 0 connected, 1 closed by the user, 2 timed out.

import AppKit

// MARK: - Arguments

struct Options {
  var folder = ""
  var health = ""
  var devMode = "unknown"
  var timeout: TimeInterval = 600
  var snapshot: String?
  var prefs: String?
  var name = "localbrowser bridge"
}

func parseOptions() -> Options {
  var options = Options()
  var args = Array(CommandLine.arguments.dropFirst())
  while !args.isEmpty {
    let flag = args.removeFirst()
    guard !args.isEmpty else { break }
    let value = args.removeFirst()
    switch flag {
    case "--folder": options.folder = value
    case "--health": options.health = value
    case "--dev-mode": options.devMode = value
    case "--timeout": options.timeout = TimeInterval(value) ?? 600
    case "--snapshot": options.snapshot = value
    case "--prefs": options.prefs = value
    case "--name": options.name = value
    default: break
    }
  }
  return options
}

let options = parseOptions()
guard !options.folder.isEmpty, !options.health.isEmpty else {
  FileHandle.standardError.write("usage: install-panel --folder <dir> --health <url>\n".data(using: .utf8)!)
  exit(64)
}

let chromeBundleId = "com.google.Chrome"
let accent = NSColor(calibratedRed: 0.22, green: 0.56, blue: 1.0, alpha: 1)
let success = NSColor(calibratedRed: 0.30, green: 0.82, blue: 0.46, alpha: 1)

// MARK: - The draggable tile

final class DragTile: NSView, NSDraggingSource {
  private let folder: URL
  private let icon: NSImage
  private let title: String
  private var hovering = false

  init(folder: URL, icon: NSImage, title: String) {
    self.folder = folder
    self.icon = icon
    self.title = title
    super.init(frame: .zero)
    wantsLayer = true
    layer?.cornerRadius = 12
    layer?.borderWidth = 1
    updateColors()
    addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
  }

  required init?(coder: NSCoder) { fatalError() }

  private func updateColors() {
    layer?.backgroundColor = NSColor(white: 1, alpha: hovering ? 0.12 : 0.07).cgColor
    layer?.borderColor = (hovering ? accent.withAlphaComponent(0.9) : NSColor(white: 1, alpha: 0.14)).cgColor
  }

  override func mouseEntered(with event: NSEvent) { hovering = true; updateColors(); NSCursor.openHand.set() }
  override func mouseExited(with event: NSEvent) { hovering = false; updateColors(); NSCursor.arrow.set() }
  // The panel never becomes key, so the first click must already start the drag.
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  override func draw(_ dirtyRect: NSRect) {
    let iconSize: CGFloat = 36
    icon.draw(in: NSRect(x: 14, y: (bounds.height - iconSize) / 2, width: iconSize, height: iconSize))
    let name = NSAttributedString(string: title, attributes: [
      .font: NSFont.systemFont(ofSize: 15, weight: .semibold), .foregroundColor: NSColor.white,
    ])
    name.draw(at: NSPoint(x: 62, y: (bounds.height - name.size().height) / 2))
    let hint = NSAttributedString(string: "drag me", attributes: [
      .font: NSFont.systemFont(ofSize: 12, weight: .medium), .foregroundColor: NSColor(white: 1, alpha: 0.45),
    ])
    hint.draw(at: NSPoint(x: bounds.width - hint.size().width - 38, y: (bounds.height - hint.size().height) / 2))
    // Grip dots.
    NSColor(white: 1, alpha: 0.35).setFill()
    for column in 0..<2 {
      for row in 0..<3 {
        let dot = NSRect(x: bounds.width - 26 + CGFloat(column) * 6, y: bounds.height / 2 - 8 + CGFloat(row) * 6, width: 3, height: 3)
        NSBezierPath(ovalIn: dot).fill()
      }
    }
  }

  override func mouseDown(with event: NSEvent) {
    let item = NSDraggingItem(pasteboardWriter: folder as NSURL)
    let size = NSSize(width: 72, height: 72)
    let image = NSImage(size: size, flipped: false) { rect in
      self.icon.draw(in: rect.insetBy(dx: 4, dy: 4))
      return true
    }
    let origin = convert(event.locationInWindow, from: nil)
    item.setDraggingFrame(NSRect(x: origin.x - size.width / 2, y: origin.y - size.height / 2, width: size.width, height: size.height), contents: image)
    beginDraggingSession(with: [item], event: event, source: self)
  }

  func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
    context == .outsideApplication ? [.copy, .link, .generic] : []
  }
}

// MARK: - The card

final class Card: NSView {
  let status = NSTextField(labelWithString: "")
  let spinner = NSProgressIndicator()
  let close = NSButton(title: "", target: nil, action: nil)
  let detail = NSTextField(labelWithString: "")
  private let arrow = NSImageView()

  init(options: Options, width: CGFloat) {
    super.init(frame: NSRect(x: 0, y: 0, width: width, height: 0))
    wantsLayer = true
    layer?.cornerRadius = 18
    layer?.backgroundColor = NSColor(calibratedRed: 0.11, green: 0.12, blue: 0.14, alpha: 0.98).cgColor
    layer?.borderWidth = 1
    layer?.borderColor = NSColor(white: 1, alpha: 0.16).cgColor

    let folder = URL(fileURLWithPath: options.folder)
    let iconPath = folder.appendingPathComponent("icons/icon-128.png").path
    let icon = NSImage(contentsOfFile: iconPath) ?? NSWorkspace.shared.icon(forFile: options.folder)

    arrow.image = NSImage(systemSymbolName: "arrowshape.up.fill", accessibilityDescription: nil)?
      .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 24, weight: .bold))
    arrow.contentTintColor = accent

    let headline = NSTextField(labelWithAttributedString: Card.headline(name: options.name))
    headline.lineBreakMode = .byTruncatingTail

    detail.font = NSFont.systemFont(ofSize: 12.5)
    setDeveloperMode(on: options.devMode == "on")

    let tile = DragTile(folder: folder, icon: icon, title: options.name)

    status.font = NSFont.systemFont(ofSize: 12.5)
    status.textColor = NSColor(white: 1, alpha: 0.6)
    status.stringValue = "Waiting for the extension to connect…"
    spinner.style = .spinning
    spinner.controlSize = .small
    spinner.appearance = NSAppearance(named: .darkAqua)
    spinner.startAnimation(nil)

    close.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Close")?
      .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold))
    close.isBordered = false
    close.contentTintColor = NSColor(white: 1, alpha: 0.5)

    for view in [arrow, headline, detail, tile, spinner, status, close] as [NSView] {
      view.translatesAutoresizingMaskIntoConstraints = false
      addSubview(view)
    }
    NSLayoutConstraint.activate([
      arrow.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 22),
      arrow.topAnchor.constraint(equalTo: topAnchor, constant: 18),
      arrow.widthAnchor.constraint(equalToConstant: 30),
      headline.leadingAnchor.constraint(equalTo: arrow.trailingAnchor, constant: 12),
      headline.topAnchor.constraint(equalTo: topAnchor, constant: 16),
      headline.trailingAnchor.constraint(lessThanOrEqualTo: close.leadingAnchor, constant: -8),
      detail.leadingAnchor.constraint(equalTo: headline.leadingAnchor),
      detail.topAnchor.constraint(equalTo: headline.bottomAnchor, constant: 3),
      close.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16),
      close.topAnchor.constraint(equalTo: topAnchor, constant: 16),
      tile.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 18),
      tile.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -18),
      tile.topAnchor.constraint(equalTo: detail.bottomAnchor, constant: 14),
      tile.heightAnchor.constraint(equalToConstant: 60),
      spinner.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 22),
      spinner.topAnchor.constraint(equalTo: tile.bottomAnchor, constant: 12),
      status.leadingAnchor.constraint(equalTo: spinner.trailingAnchor, constant: 8),
      status.centerYAnchor.constraint(equalTo: spinner.centerYAnchor),
      bottomAnchor.constraint(equalTo: spinner.bottomAnchor, constant: 14),
      widthAnchor.constraint(equalToConstant: width),
    ])
    layoutSubtreeIfNeeded()
    setFrameSize(fittingSize)
  }

  required init?(coder: NSCoder) { fatalError() }

  static func headline(name: String) -> NSAttributedString {
    let text = NSMutableAttributedString(string: "Drag ", attributes: [.font: NSFont.systemFont(ofSize: 16), .foregroundColor: NSColor(white: 1, alpha: 0.75)])
    text.append(NSAttributedString(string: name, attributes: [.font: NSFont.systemFont(ofSize: 16, weight: .semibold), .foregroundColor: NSColor.white]))
    text.append(NSAttributedString(string: " onto this page to install it", attributes: [.font: NSFont.systemFont(ofSize: 16), .foregroundColor: NSColor(white: 1, alpha: 0.75)]))
    return text
  }

  func setDeveloperMode(on: Bool) {
    detail.stringValue = on
      ? "Developer mode is on. Drop the tile anywhere on this page."
      : "First turn on Developer mode, at the top right of this page."
    detail.textColor = on ? NSColor(white: 1, alpha: 0.6) : NSColor(calibratedRed: 1.0, green: 0.78, blue: 0.35, alpha: 1)
  }

  func showConnected(build: String) {
    detail.stringValue = "The extension is loaded."
    detail.textColor = NSColor(white: 1, alpha: 0.6)
    spinner.stopAnimation(nil)
    spinner.isHidden = true
    status.textColor = success
    status.stringValue = "✓  Connected" + (build.isEmpty ? "." : " (build \(build)).") + " You're set."
    arrow.image = NSImage(systemSymbolName: "checkmark.circle.fill", accessibilityDescription: nil)?
      .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 24, weight: .bold))
    arrow.contentTintColor = success
  }
}

// MARK: - Snapshot mode (for checking the design without showing a window)

if let path = options.snapshot {
  _ = NSApplication.shared
  let card = Card(options: options, width: 620)
  let host = NSView(frame: card.frame.insetBy(dx: -20, dy: -20))
  host.wantsLayer = true
  host.layer?.backgroundColor = NSColor(white: 0.2, alpha: 1).cgColor
  card.setFrameOrigin(NSPoint(x: 20, y: 20))
  host.addSubview(card)
  let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
  window.contentView = host
  host.layoutSubtreeIfNeeded()
  host.displayIfNeeded()
  let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds)!
  host.cacheDisplay(in: host.bounds, to: rep)
  try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: path))
  exit(0)
}

// MARK: - The panel that follows Chrome

final class Controller: NSObject, NSApplicationDelegate {
  var panel: NSPanel!
  var card: Card!
  var exitCode: Int32 = 2
  let started = Date()
  var connected = false

  func applicationDidFinishLaunching(_ notification: Notification) {
    card = Card(options: options, width: 620)
    card.close.target = self
    card.close.action = #selector(closeByUser)

    panel = NSPanel(contentRect: card.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.level = .floating
    panel.hidesOnDeactivate = false
    panel.isMovableByWindowBackground = false
    // On every desktop and over full-screen windows, so it is wherever the Chrome window is.
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    panel.contentView = card

    Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in self.follow() }
    Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { _ in self.poll() }
    Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { _ in self.readDeveloperMode() }
    follow()
  }

  // The frontmost Chrome window on the desktops that are showing now, in AppKit coordinates.
  func chromeWindowFrame() -> NSRect? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
    let chromePids = Set(NSRunningApplication.runningApplications(withBundleIdentifier: chromeBundleId).map { $0.processIdentifier })
    guard let primaryHeight = NSScreen.screens.first?.frame.height else { return nil }
    for info in list {
      guard let pid = info[kCGWindowOwnerPID as String] as? pid_t, chromePids.contains(pid),
            (info[kCGWindowLayer as String] as? Int) == 0,
            let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
            let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
            bounds.width > 400, bounds.height > 300 else { continue }
      return NSRect(x: bounds.minX, y: primaryHeight - bounds.maxY, width: bounds.width, height: bounds.height)
    }
    return nil
  }

  func follow() {
    // Show only while Chrome is the app in front: the panel belongs to that window, not to the screen.
    let chromeInFront = NSWorkspace.shared.frontmostApplication?.bundleIdentifier == chromeBundleId
    guard chromeInFront, let frame = chromeWindowFrame() else {
      if panel.isVisible { panel.orderOut(nil) }
      return
    }
    let size = panel.frame.size
    var origin = NSPoint(x: frame.midX - size.width / 2, y: frame.minY + 28)
    // Keep it on the screen that holds the window, even if the window hangs off an edge.
    if let screen = NSScreen.screens.first(where: { $0.frame.intersects(frame) })?.visibleFrame {
      origin.x = min(max(origin.x, screen.minX + 12), screen.maxX - size.width - 12)
      origin.y = min(max(origin.y, screen.minY + 12), screen.maxY - size.height - 12)
    }
    if panel.frame.origin != origin { panel.setFrameOrigin(origin) }
    if !panel.isVisible { panel.orderFrontRegardless() }
  }

  func poll() {
    if connected { return }
    if Date().timeIntervalSince(started) > options.timeout { finish(2) }
    guard let url = URL(string: options.health) else { return }
    var request = URLRequest(url: url)
    request.timeoutInterval = 2
    URLSession.shared.dataTask(with: request) { data, _, _ in
      guard let data, let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let ext = json["extension"] as? [String: Any], ext["connected"] as? Bool == true else { return }
      DispatchQueue.main.async {
        guard !self.connected else { return }
        self.connected = true
        self.card.showConnected(build: ext["build"] as? String ?? "")
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { self.finish(0) }
      }
    }.resume()
  }

  // One boolean from Chrome's settings file, so the first line stops asking once the toggle is on.
  // Chrome writes the file a few seconds after the click.
  func readDeveloperMode() {
    guard !connected, let path = options.prefs, let data = FileManager.default.contents(atPath: path),
          let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let ui = (json["extensions"] as? [String: Any])?["ui"] as? [String: Any] else { return }
    card.setDeveloperMode(on: ui["developer_mode"] as? Bool == true)
  }

  @objc func closeByUser() { finish(connected ? 0 : 1) }

  func finish(_ code: Int32) {
    exitCode = code
    exit(code)
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let controller = Controller()
app.delegate = controller
app.run()
