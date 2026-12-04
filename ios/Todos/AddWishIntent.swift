// Saying a wish from outside the app: a Shortcuts action, which Siri also knows
// ("Add a wish in Todos"). Like Log Habit, it goes through the queue, so it is kept
// if the Mac can't be reached, and it waits a moment to say what the Mac made of it:
// "Said on 3 days, so it is a pre-habit now."

import AppIntents
import TodosKit

struct AddWishIntent: AppIntent {
    static let title: LocalizedStringResource = "Add a Wish"
    static let description = IntentDescription(
        "Says something you’d like to do, such as “learn the cello”. Said on three days, it becomes a pre-habit in Todos: a small trial on its way to a habit. If your Mac can’t be reached, the wish is kept on this iPhone and counted when it can.",
        categoryName: "Habits"
    )
    static let openAppWhenRun = false

    @Parameter(title: "Wish", requestValueDialog: "What would you like to do?")
    var text: String

    static var parameterSummary: some ParameterSummary {
        Summary("Add the wish \(\.$text)")
    }

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        let said = (WishLine.parse(text) ?? text).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !said.isEmpty else { throw AddWishError.empty }
        switch await AppModel.shared.wishFromOutside(said) {
        case .said(let message):
            return .result(dialog: "\(message)")
        case .waiting:
            return .result(dialog: "\(AspirationText.savedWish)")
        case .refused(let message):
            throw AddWishError.refused(message)
        case .notPaired:
            throw AddWishError.notPaired
        }
    }
}

enum AddWishError: Error, CustomLocalizedStringResourceConvertible {
    case notPaired
    case empty
    case refused(String)

    var localizedStringResource: LocalizedStringResource {
        switch self {
        case .notPaired: "Open Todos and pair it with your Mac first."
        case .empty: "Say what you’d like to do."
        case .refused(let message): "\(message)"
        }
    }
}
