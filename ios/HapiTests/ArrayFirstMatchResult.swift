extension Array {
    /// Recursive view searches must visit a matching subtree only once.
    /// A lazy compactMap followed by first can recompute the matching element.
    func firstMatchResult<T>(_ search: (Element) -> T?) -> T? {
        for element in self {
            if let result = search(element) { return result }
        }
        return nil
    }
}
