// Named places, kept on this iPhone only.
//
// When a pre-habit is done, the phone can say where: if the owner lets Todos use
// their location while it is open, the attempt is given the name of the place it
// is within 200 m of ("Stanford"), and a new spot can be named on the spot. Only
// the name is ever sent to the Mac. The coordinates stay here, in places.json
// beside the rest of what this iPhone keeps for its Mac, and go when it is unpaired.

import Foundation

/// A point on the earth, in degrees.
public struct PlacePoint: Codable, Sendable, Hashable {
    public var latitude: Double
    public var longitude: Double

    public init(latitude: Double, longitude: Double) {
        self.latitude = latitude
        self.longitude = longitude
    }

    /// Metres between two points along the earth's surface (the haversine formula, on a sphere: close enough for "within 200 m").
    public func distance(to other: PlacePoint) -> Double {
        let radius = 6_371_000.0
        let φ1 = latitude * .pi / 180, φ2 = other.latitude * .pi / 180
        let dφ = (other.latitude - latitude) * .pi / 180
        let dλ = (other.longitude - longitude) * .pi / 180
        let a = sin(dφ / 2) * sin(dφ / 2) + cos(φ1) * cos(φ2) * sin(dλ / 2) * sin(dλ / 2)
        return 2 * radius * atan2(sqrt(a), sqrt(1 - a))
    }
}

public struct NamedPlace: Codable, Sendable, Hashable, Identifiable {
    public var name: String
    public var point: PlacePoint

    public var id: String { name.lowercased() }

    public init(name: String, point: PlacePoint) {
        self.name = name
        self.point = point
    }
}

public struct PlaceBook: Codable, Sendable, Equatable {
    /// How near a named place an attempt must be to take its name. Fixed, as on the Mac (docs/ASPIRATIONS-TUNING.md).
    public static let radius = 200.0

    public var places: [NamedPlace] = []

    public init(places: [NamedPlace] = []) {
        self.places = places
    }

    /// The named place nearest to `point`, if one is within the radius.
    public func place(near point: PlacePoint) -> NamedPlace? {
        places.map { ($0, $0.point.distance(to: point)) }
            .filter { $0.1 <= Self.radius }
            .min { $0.1 < $1.1 }?.0
    }

    /// Names the place at `point`. A name already used moves to the new point: the
    /// owner said this is where it is. Two names closer together than the radius
    /// would make one of them unreachable, so a name given where another already is replaces it.
    public mutating func name(_ name: String, at point: PlacePoint) {
        let cleaned = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return }
        places.removeAll { $0.id == cleaned.lowercased() || $0.point.distance(to: point) <= Self.radius }
        places.append(NamedPlace(name: cleaned, point: point))
    }

    public mutating func forget(_ name: String) {
        places.removeAll { $0.id == name.lowercased() }
    }

    /// The place names to offer, most likely first: those used last, then the plan's, then
    /// any other named here. Without the location, this is all there is to go on.
    public func suggestions(lastUsed: [String], planned: String? = nil, limit: Int = 6) -> [String] {
        var seen: Set<String> = []
        var out: [String] = []
        for name in lastUsed + [planned].compactMap({ $0 }) + places.map(\.name) {
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed.lowercased()).inserted else { continue }
            out.append(trimmed)
        }
        return Array(out.prefix(limit))
    }
}
