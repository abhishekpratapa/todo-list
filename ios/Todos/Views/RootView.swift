// The top of the app: pairing until this iPhone knows a Mac, then three tabs: the
// task list, what is due today, and the habits. Quick capture floats over the list,
// one tap away.

import SwiftUI
import TodosKit

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            switch model.phase {
            case .launching:
                ProgressView()
            case .unpaired:
                PairingView()
            case .paired:
                MainView()
            }
        }
        .task {
            await model.start()
            await model.activate()
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active: Task { await model.activate() }
            case .background:
                model.deactivate()
                BackgroundRefresh.schedule() // ask iOS to wake the app now and then to refresh
            default: break
            }
        }
    }
}

struct MainView: View {
    enum Tab: Hashable {
        case tasks, today, habits
    }

    @Environment(AppModel.self) private var model
    @State private var tab = Tab.tasks
    @State private var capturing = false
    @State private var showingSettings = false
    @State private var path: [Int] = []
    @State private var todayPath: [Int] = []

    var body: some View {
        @Bindable var model = model
        TabView(selection: $tab) {
            tasks
                .tabItem { Label("Tasks", systemImage: "checklist") }
                .tag(Tab.tasks)
            NavigationStack(path: $todayPath) {
                TodayView()
                    .navigationDestination(for: Int.self) { TaskDetailView(taskID: $0) }
            }
            .overlay(alignment: .bottom) { notice(bottom: 16) }
            .tabItem { Label("Today", systemImage: "sun.max") }
            .badge(model.due.dueNow.count)
            .tag(Tab.today)
            HabitsView(showingSettings: $showingSettings)
                .overlay(alignment: .bottom) { notice(bottom: 16) }
                .tabItem { Label("Habits", systemImage: "flame") }
                .badge(model.habits.leftToday)
                .tag(Tab.habits)
        }
        // A reminder or the widget was tapped: go to that task, or that habit.
        .onChange(of: model.requestedTask, initial: true) { _, task in
            guard let task else { return }
            model.requestedTask = nil
            dismissSheets()
            tab = .tasks
            path = [task]
        }
        .onChange(of: model.requestedHabit, initial: true) { _, habit in
            guard habit != nil else { return } // HabitsView opens it; this only brings its tab forward
            dismissSheets()
            tab = .habits
        }
        .onChange(of: model.requestedAspiration, initial: true) { _, aspiration in
            guard aspiration != nil else { return } // HabitsView opens it, as for a habit
            dismissSheets()
            tab = .habits
        }
        .onChange(of: model.requestedHabits, initial: true) { _, wanted in
            guard wanted else { return }
            model.requestedHabits = false
            dismissSheets()
            tab = .habits
        }
        .animation(.snappy, value: model.notice)
        .sheet(isPresented: $capturing) { QuickCaptureView() }
        .sheet(isPresented: $showingSettings) { SettingsView() }
        .sheet(isPresented: $model.isShowingSync) { SyncView() }
    }

    private var tasks: some View {
        NavigationStack(path: $path) {
            TaskListView(showingSettings: $showingSettings)
                .navigationDestination(for: Int.self) { TaskDetailView(taskID: $0) }
        }
        .overlay(alignment: .bottom) { notice(bottom: 92) }
        .overlay(alignment: .bottomTrailing) {
            CaptureButton { capturing = true }
                .padding(.trailing, 20)
                .padding(.bottom, 16)
                .ignoresSafeArea(.keyboard, edges: .bottom) // stays put, under the keyboard, instead of covering a text field
        }
    }

    private func dismissSheets() {
        capturing = false
        showingSettings = false
        model.isShowingSync = false
    }

    /// A short message over the bottom of a tab, gone by itself after a few seconds.
    @ViewBuilder
    private func notice(bottom: CGFloat) -> some View {
        if let notice = model.notice {
            NoticeView(notice: notice)
                .padding(.bottom, bottom)
                .transition(.move(edge: .bottom).combined(with: .opacity))
                .task(id: notice.id) {
                    try? await Task.sleep(for: .seconds(notice.seconds))
                    if model.notice?.id == notice.id { model.notice = nil }
                }
        }
    }
}

/// The floating "+" that opens quick capture.
struct CaptureButton: View {
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "plus")
                .font(.title2.weight(.semibold))
                .foregroundStyle(.white)
                .frame(width: 58, height: 58)
                .background(Color.accentColor, in: Circle())
                .shadow(color: .black.opacity(0.25), radius: 6, y: 3)
        }
        .accessibilityLabel("Quick capture")
        .accessibilityHint("Adds a task from one line")
    }
}

struct NoticeView: View {
    var notice: AppModel.Notice

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(notice.text, systemImage: notice.isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
            ForEach(Array(notice.lines.enumerated()), id: \.offset) { _, line in
                Text("• " + line).font(.footnote)
            }
        }
        .font(.subheadline)
        .foregroundStyle(.white)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(notice.isError ? Color.red : Color.black.opacity(0.82), in: RoundedRectangle(cornerRadius: notice.lines.isEmpty ? 22 : 16, style: .continuous))
        .padding(.horizontal, 20)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isStaticText)
        .onAppear { AccessibilityNotification.Announcement(([notice.text] + notice.lines).joined(separator: ". ")).post() }
    }
}
