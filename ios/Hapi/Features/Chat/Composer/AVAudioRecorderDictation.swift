import AVFoundation
import Foundation
import HapiClient

/// `DictationRecorder` over `AVAudioRecorder`: AAC in an MPEG-4 container
/// (`.m4a`), a format every hub transcription provider accepts (the contract
/// allows any `audio/` type or mp4; the web itself falls back to mp4 on
/// Safari). Mono 44.1 kHz @ 96 kbps keeps minutes of speech far below the
/// endpoint's 25 MB cap. Mirrors the Android `MediaRecorderDictation`.
///
/// Requires `NSMicrophoneUsageDescription` (Info.plist) and the record
/// permission — the composer requests it before `start()`.
@MainActor
final class AVAudioRecorderDictation: DictationRecorder {
    let filename = "speech.m4a"
    let mimeType = "audio/mp4"

    private var recorder: AVAudioRecorder?
    private var output: URL?
    private var interruptionObserver: NSObjectProtocol?
    private var interruptionHandler: (@MainActor () -> Void)?

    enum RecorderError: LocalizedError {
        case alreadyRecording
        case couldNotStart

        var errorDescription: String? {
            switch self {
            case .alreadyRecording:
                return "A recording is already in progress"
            case .couldNotStart:
                return "Could not start recording"
            }
        }
    }

    deinit {
        if let observer = interruptionObserver {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    func setInterruptionHandler(_ handler: (@MainActor () -> Void)?) {
        interruptionHandler = handler
    }

    func currentAudioLevel() -> Float {
        guard let audioRecorder = recorder, audioRecorder.isRecording else { return 0 }
        audioRecorder.updateMeters()
        let power = audioRecorder.averagePower(forChannel: 0)
        // Map -55 dB ... -5 dB onto 0 ... 1 with a slight curve so normal speech
        // visibly animates without pinning at 100%.
        let minDb: Float = -55
        let maxDb: Float = -5
        let clamped = min(max(power, minDb), maxDb)
        let normalized = (clamped - minDb) / (maxDb - minDb)
        return pow(normalized, 1.3)
    }

    func start() throws {
        guard recorder == nil else { throw RecorderError.alreadyRecording }
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(
            .playAndRecord,
            mode: .default,
            options: [.defaultToSpeaker, .allowBluetoothHFP, .allowBluetoothA2DP]
        )
        try session.setActive(true)

        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("dictation-\(UUID().uuidString).m4a")
        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 44_100,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 96_000,
        ]
        do {
            let audioRecorder = try AVAudioRecorder(url: url, settings: settings)
            audioRecorder.isMeteringEnabled = true
            guard audioRecorder.record() else {
                throw RecorderError.couldNotStart
            }
            recorder = audioRecorder
            output = url
            installInterruptionObserver()
        } catch {
            try? FileManager.default.removeItem(at: url)
            deactivateSession()
            throw error
        }
    }

    func stop() throws -> Data? {
        removeInterruptionObserver()
        guard let audioRecorder = recorder, let url = output else { return nil }
        recorder = nil
        output = nil
        audioRecorder.stop()
        deactivateSession()
        defer { try? FileManager.default.removeItem(at: url) }
        // A take stopped immediately after start may hold no usable audio —
        // treat as an empty take (the controller reports it).
        guard let bytes = try? Data(contentsOf: url), !bytes.isEmpty else { return nil }
        return bytes
    }

    func cancel() {
        removeInterruptionObserver()
        guard let audioRecorder = recorder else { return }
        recorder = nil
        audioRecorder.stop()
        audioRecorder.deleteRecording()
        if let url = output {
            try? FileManager.default.removeItem(at: url)
        }
        output = nil
        deactivateSession()
    }

    private func installInterruptionObserver() {
        removeInterruptionObserver()
        interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] notification in
            guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .began else {
                return
            }
            MainActor.assumeIsolated {
                guard let self, self.recorder != nil else { return }
                self.cancel()
                self.interruptionHandler?()
            }
        }
    }

    private func removeInterruptionObserver() {
        if let observer = interruptionObserver {
            NotificationCenter.default.removeObserver(observer)
            interruptionObserver = nil
        }
    }

    private func deactivateSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(false, options: [.notifyOthersOnDeactivation])
        // Reset back to ambient + mixWithOthers so returning to the app later
        // does not silently pause the user's background music or podcasts.
        try? session.setCategory(.ambient, options: [.mixWithOthers])
    }
}
