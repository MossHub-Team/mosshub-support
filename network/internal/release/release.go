// Package release holds the library and integration identities. None of
// these values advances the public channel of a client application.
package release

const (
	Library        = "0.3.0"
	Build          = "20261230.3"
	Series         = "mossnet." + Build
	Internal       = Library + "-" + Series
	Wire           = 1
	AccountsSchema = 100
	AndroidCode    = 1
)

type Info struct {
	Component string `json:"component"`
	Version   string `json:"version"`
	Library   string `json:"library"`
	Protocol  int    `json:"protocol"`
	Tag       string `json:"tag"`
}

func Component(name string) Info {
	return Info{Component: name, Version: Internal, Library: Library, Protocol: Wire, Tag: Series}
}
