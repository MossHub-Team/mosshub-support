// Offline administrator operation. No HTTP handler exposes account creation.
package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	_ "github.com/jackc/pgx/v5/stdlib"
	"log"
	"os"
	"strings"
)

func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
func need(k string) string {
	v := os.Getenv(k)
	if v == "" {
		log.Fatal("Missing ", k)
	}
	return v
}
func main() {
	a, e := sql.Open("pgx", need("ACCOUNT_DATABASE_URL"))
	check(e)
	defer a.Close()
	d, e := sql.Open("pgx", need("DATABASE_URL"))
	check(e)
	defer d.Close()
	issuer := need("OIDC_ISSUER")
	bind := func(sub, email, name string, staff bool) {
		email = strings.ToLower(strings.TrimSpace(email))
		if sub == "" || name == "" || !strings.Contains(email, "@") {
			log.Fatal("Invalid account")
		}
		tx, e := d.Begin()
		check(e)
		defer tx.Rollback()
		var uid, legacy string
		check(tx.QueryRow("INSERT INTO identity_users DEFAULT VALUES RETURNING id").Scan(&uid))
		_, e = tx.Exec("INSERT INTO identity_external(issuer,subject,user_id,email_norm) VALUES($1,$2,$3,$4)", issuer, sub, uid, email)
		check(e)
		if staff {
			_, e = tx.Exec("INSERT INTO support_agents(user_id,granted_by) VALUES($1,$1)", uid)
			check(e)
		}
		check(a.QueryRow("INSERT INTO identity_users(username,email_norm,email_verified) VALUES($1,$2,true) RETURNING id::text", name, email).Scan(&legacy))
		_, e = tx.Exec("INSERT INTO identity_legacy_links VALUES('main',$1,$2)", legacy, uid)
		check(e)
		check(tx.Commit())
		fmt.Println("Bound account", uid, "staff", staff)
	}
	if len(os.Args) == 3 && os.Args[1] == "lab" {
		var r struct {
			Realm string
			Users []struct{ ID, Email, Username string }
		}
		data, e := os.ReadFile(os.Args[2])
		check(e)
		check(json.Unmarshal(data, &r))
		if r.Realm != "support" || len(r.Users) != 2 || r.Users[0].Email != "customer@example.invalid" || r.Users[1].Email != "staff@example.invalid" {
			log.Fatal("Expected local lab realm")
		}
		for i, u := range r.Users {
			bind(u.ID, u.Email, u.Username, i == 1)
		}
		return
	}
	if len(os.Args) != 5 || (os.Args[4] != "staff" && os.Args[4] != "customer") {
		log.Fatal("provision SUBJECT VERIFIED_EMAIL NAME customer|staff")
	}
	bind(os.Args[1], os.Args[2], os.Args[3], os.Args[4] == "staff")
}
