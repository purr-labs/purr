// Package cache holds the session claim contracts and the verified-token cache.
package cache

import "time"

// SessionClaims are the verified claims of one session token.
type SessionClaims struct {
	UserID           string
	OrgID            string
	IssuedAt         time.Time
	ExpiresAt        time.Time
	Scopes           []string
	TokenFingerprint string
}

// ClockSkewPolicy bounds how far a token's issue time may sit in the future.
type ClockSkewPolicy struct {
	MaxSkew time.Duration
}

// Entry is one cached value and the moment it expires.
type Entry[V any] struct {
	Value     V
	ExpiresAt time.Time
}

// TTLStoreOptions configure a TTLStore.
type TTLStoreOptions struct {
	MaxEntries int
	DefaultTTL time.Duration
}
