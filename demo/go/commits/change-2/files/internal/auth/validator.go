package auth

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"time"

	"github.com/demo/auth-gateway/internal/cache"
)

const clockSkewBudget = 15 * time.Second

type tokenPayload struct {
	Sub    string `json:"sub"`
	Org    string `json:"org"`
	Iat    *int64 `json:"iat"`
	Exp    *int64 `json:"exp"`
	Scopes []any  `json:"scopes"`
}

// VerifySessionClaims decodes rawToken's claims and checks they are complete
// and current at now. It returns nil for a token that fails any check.
func VerifySessionClaims(rawToken string, now time.Time) *cache.SessionClaims {
	segments := strings.Split(rawToken, ".")
	if len(segments) != 3 {
		return nil
	}
	body, err := base64.RawURLEncoding.DecodeString(segments[1])
	if err != nil {
		return nil
	}
	var payload tokenPayload
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil
	}
	if payload.Sub == "" || payload.Org == "" || payload.Iat == nil || payload.Exp == nil {
		return nil
	}
	issuedAt := time.Unix(*payload.Iat, 0)
	expiresAt := time.Unix(*payload.Exp, 0)
	if issuedAt.After(now.Add(clockSkewBudget)) {
		return nil
	}
	if !now.Before(expiresAt) {
		return nil
	}
	scopes := []string{}
	for _, item := range payload.Scopes {
		if scope, ok := item.(string); ok {
			scopes = append(scopes, scope)
		}
	}
	return &cache.SessionClaims{
		UserID:           payload.Sub,
		OrgID:            payload.Org,
		IssuedAt:         issuedAt,
		ExpiresAt:        expiresAt,
		Scopes:           scopes,
		TokenFingerprint: rawToken[:8],
	}
}
