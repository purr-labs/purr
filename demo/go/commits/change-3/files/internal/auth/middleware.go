// Package auth guards edge routes with bearer session tokens.
package auth

import (
	"strings"
	"time"

	"github.com/demo/auth-gateway/internal/cache"
)

// ExtractBearerToken returns the token of a "Bearer" Authorization header value.
func ExtractBearerToken(headerValue string) (string, bool) {
	trimmed := strings.TrimSpace(headerValue)
	if len(trimmed) < 7 || !strings.EqualFold(trimmed[:7], "bearer ") {
		return "", false
	}
	raw := strings.TrimSpace(trimmed[7:])
	return raw, raw != ""
}

// AuthenticateRequest returns the verified session of an Authorization header
// value, or nil when it carries no valid bearer token. Verified sessions are
// cached in sessions until they expire.
func AuthenticateRequest(
	headerValue string,
	sessions *cache.TTLStore[*cache.SessionClaims],
	now time.Time,
) *cache.SessionClaims {
	rawToken, ok := ExtractBearerToken(headerValue)
	if !ok {
		return nil
	}

	if cached, hit := sessions.Read(rawToken, now); hit {
		return cached
	}

	verified := VerifySessionClaims(rawToken, now)
	if verified == nil {
		return nil
	}

	ttl := cache.ParseTTL(verified.ExpiresAt.Sub(now), sessions.DefaultTTL)
	sessions.Write(rawToken, verified, ttl, now)
	return verified
}
