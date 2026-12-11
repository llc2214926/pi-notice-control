import AppKit
import CoreServices
import UserNotifications

// 后台运行；只由 macOS 展示通知及授权请求。
NSApplication.shared.setActivationPolicy(.prohibited)
let center = UNUserNotificationCenter.current()
let arguments = Array(CommandLine.arguments.dropFirst())

func finish(_ status: String, message: String? = nil) -> Never {
    var result = ["status": status]
    if let message { result["message"] = message }
    if let data = try? JSONSerialization.data(withJSONObject: result) {
        FileHandle.standardOutput.write(data)
    }
    exit(0)
}

// 向系统登记后台应用身份；不打开窗口或切换焦点。
guard LSRegisterURL(Bundle.main.bundleURL as CFURL, true) == noErr else {
    finish("error", message: "Launch Services registration failed")
}

func sendOrFinish(_ settings: UNNotificationSettings) {
    guard settings.authorizationStatus == .authorized else {
        finish("denied")
    }
    guard settings.alertSetting == .enabled, settings.alertStyle != .none else {
        finish("alerts-disabled")
    }
    if arguments == ["prepare"] { finish("ready") }
    let content = UNMutableNotificationContent()
    content.title = arguments[1]
    content.body = arguments[2]
    content.sound = .default
    center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)) { error in
        if let error { finish("error", message: error.localizedDescription) }
        finish("sent")
    }
}

guard arguments == ["prepare"] || (arguments.count == 3 && arguments[0] == "send") else {
    finish("error", message: "Invalid notification arguments")
}
center.getNotificationSettings { settings in
    if settings.authorizationStatus == .notDetermined {
        center.requestAuthorization(options: [.alert, .sound]) { _, error in
            if let error { finish("error", message: error.localizedDescription) }
            center.getNotificationSettings(completionHandler: sendOrFinish)
        }
    } else {
        sendOrFinish(settings)
    }
}
RunLoop.main.run()
