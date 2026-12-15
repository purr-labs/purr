package cache

import "time"

// MaxTTL caps how long a verified session stays cached.
const MaxTTL = 15 * time.Minute

// ParseTTL picks how long to cache a session: raw, or fallback when raw is
// zero, never longer than MaxTTL, and ending a little before the token does.
func ParseTTL(raw, fallback time.Duration) time.Duration {
	candidate := raw
	if candidate == 0 {
		candidate = fallback
	}
	if candidate <= 0 {
		return 0
	}
	capped := min(candidate, MaxTTL)
	// Expire the entry a little before its token, so a cache hit never serves a
	// token that lapses mid-request. A TTL shorter than the margin stays whole.
	const margin = 5 * time.Second
	if capped <= margin {
		return capped
	}
	return capped - margin
}

// TTLStore maps keys to values until each value expires, holding at most
// MaxEntries of them. It is not safe for concurrent use.
type TTLStore[V any] struct {
	DefaultTTL time.Duration
	MaxEntries int
	entries    map[string]Entry[V]
}

// NewTTLStore returns an empty store configured by options.
func NewTTLStore[V any](options TTLStoreOptions) *TTLStore[V] {
	return &TTLStore[V]{
		DefaultTTL: options.DefaultTTL,
		MaxEntries: max(1, options.MaxEntries),
		entries:    make(map[string]Entry[V]),
	}
}

// Read returns the value cached under key, dropping it if it has expired.
func (s *TTLStore[V]) Read(key string, now time.Time) (V, bool) {
	hit, ok := s.entries[key]
	if !ok {
		var zero V
		return zero, false
	}
	if !now.Before(hit.ExpiresAt) {
		delete(s.entries, key)
		var zero V
		return zero, false
	}
	return hit.Value, true
}

// Write caches value under key for ttl. A full store first drops the entry
// closest to expiry.
func (s *TTLStore[V]) Write(key string, value V, ttl time.Duration, now time.Time) {
	if ttl <= 0 {
		return
	}
	if _, exists := s.entries[key]; !exists && len(s.entries) >= s.MaxEntries {
		s.evictSoonest()
	}
	s.entries[key] = Entry[V]{Value: value, ExpiresAt: now.Add(ttl)}
}

func (s *TTLStore[V]) evictSoonest() {
	var soonestKey string
	var soonest time.Time
	first := true
	for key, entry := range s.entries {
		if first || entry.ExpiresAt.Before(soonest) {
			soonestKey, soonest, first = key, entry.ExpiresAt, false
		}
	}
	delete(s.entries, soonestKey)
}
