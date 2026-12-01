import SwiftUI

@main
struct BlankFrameControl: App {
  var body: some Scene {
    WindowGroup {
      Color.black.ignoresSafeArea().statusBarHidden(true).persistentSystemOverlays(.hidden)
    }
  }
}
