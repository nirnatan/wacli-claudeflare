// Oracle for the store port. Copied into wacli's tree as cmd/fixturegen/main.go by tools/fixtures/run.mjs.
//
//	fixturegen --list-methods                  exported method names of *store.DB, one per line
//	fixturegen --schema <db-path>              fresh schema (sqlite_master rows) and table contents
//	fixturegen <scenario.json> <db-path>       replay {method,args} calls and dump return values and tables
package main

import (
	"bytes"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"sort"
	"strings"
	"time"

	_ "github.com/mattn/go-sqlite3"
	"github.com/openclaw/wacli/internal/store"
)

type call struct {
	Method string            `json:"method"`
	Args   []json.RawMessage `json:"args"`
}

type result struct {
	Method  string `json:"method"`
	Returns []any  `json:"returns"`
	Error   string `json:"error,omitempty"`
}

type masterRow struct {
	Type    string  `json:"type"`
	Name    string  `json:"name"`
	TblName string  `json:"tbl_name"`
	SQL     *string `json:"sql"`
}

func main() {
	switch {
	case len(os.Args) == 2 && os.Args[1] == "--list-methods":
		listMethods()
	case len(os.Args) == 3 && os.Args[1] == "--schema":
		schema(os.Args[2])
	case len(os.Args) == 3:
		replay(os.Args[1], os.Args[2])
	default:
		fmt.Fprintln(os.Stderr, "usage: fixturegen --list-methods | --schema <db-path> | <scenario.json> <db-path>")
		os.Exit(2)
	}
}

func listMethods() {
	t := reflect.TypeOf(&store.DB{})
	names := make([]string, 0, t.NumMethod())
	for i := 0; i < t.NumMethod(); i++ {
		names = append(names, t.Method(i).Name)
	}
	sort.Strings(names)
	for _, n := range names {
		fmt.Println(n)
	}
}

func schema(path string) {
	db, err := store.Open(path)
	check(err)
	check(db.Close())
	raw, err := sql.Open("sqlite3", "file:"+path+"?mode=ro")
	check(err)
	defer raw.Close()
	rows, err := raw.Query(`SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY rowid`)
	check(err)
	master := []masterRow{}
	for rows.Next() {
		var m masterRow
		check(rows.Scan(&m.Type, &m.Name, &m.TblName, &m.SQL))
		master = append(master, m)
	}
	check(rows.Err())
	rows.Close()
	emit(map[string]any{"master": master, "tables": dump(path)})
}

func replay(scenarioPath, dbPath string) {
	raw, err := os.ReadFile(scenarioPath)
	check(err)
	var calls []call
	check(json.Unmarshal(raw, &calls))
	db, err := store.Open(dbPath)
	check(err)
	var results []result
	errType := reflect.TypeOf((*error)(nil)).Elem()
	for _, c := range calls {
		if c.Method == execMethod {
			results = append(results, execSQL(db, c.Args))
			continue
		}
		m := reflect.ValueOf(db).MethodByName(c.Method)
		if !m.IsValid() {
			check(fmt.Errorf("no such method %s", c.Method))
		}
		t := m.Type()
		if t.NumIn() != len(c.Args) {
			check(fmt.Errorf("%s wants %d args, got %d", c.Method, t.NumIn(), len(c.Args)))
		}
		in := make([]reflect.Value, t.NumIn())
		for i := range in {
			p := reflect.New(t.In(i))
			check(unmarshalByFieldName(c.Args[i], p.Interface()))
			in[i] = p.Elem()
		}
		r := result{Method: c.Method, Returns: []any{}}
		for _, v := range m.Call(in) {
			if v.Type().Implements(errType) {
				if !v.IsNil() {
					r.Error = v.Interface().(error).Error()
				}
				continue
			}
			r.Returns = append(r.Returns, goShape(v))
		}
		results = append(results, r)
	}
	check(db.Close())
	emit(map[string]any{"results": results, "tables": dump(dbPath)})
}

// execMethod is the reserved scenario step that runs raw SQL, to plant rows no store method writes.
const execMethod = "$exec"

// execSQL runs the step's args [sql, [bindings...]] on the store's own connection through the patched-in store.FixtureExec.
func execSQL(db *store.DB, args []json.RawMessage) result {
	r := result{Method: execMethod, Returns: []any{}}
	var query string
	var raw []any
	if len(args) != 2 {
		check(fmt.Errorf("%s wants [sql, [bindings...]]", execMethod))
	}
	check(json.Unmarshal(args[0], &query))
	dec := json.NewDecoder(bytes.NewReader(args[1]))
	dec.UseNumber()
	check(dec.Decode(&raw))
	bindings := make([]any, len(raw))
	for i, v := range raw {
		switch x := v.(type) {
		case nil, string:
			bindings[i] = x
		case json.Number:
			if n, err := x.Int64(); err == nil {
				bindings[i] = n
			} else {
				f, err := x.Float64()
				check(err)
				bindings[i] = f
			}
		default:
			check(fmt.Errorf("%s binding %d must be a string, number or null", execMethod, i))
		}
	}
	if err := store.FixtureExec(db, query, bindings...); err != nil {
		r.Error = err.Error()
	}
	return r
}

func emit(v any) {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", " ")
	enc.SetEscapeHTML(false)
	check(enc.Encode(v))
}

func dump(path string) map[string][]map[string]any {
	db, err := sql.Open("sqlite3", "file:"+path+"?mode=ro")
	check(err)
	defer db.Close()
	rows, err := db.Query(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'messages_fts_%' ORDER BY name`)
	check(err)
	var names []string
	for rows.Next() {
		var n string
		check(rows.Scan(&n))
		names = append(names, n)
	}
	check(rows.Err())
	rows.Close()
	sort.Strings(names)
	tables := map[string][]map[string]any{}
	for _, n := range names {
		r, err := db.Query(`SELECT * FROM "` + n + `" ORDER BY 1, 2`)
		if err != nil {
			r, err = db.Query(`SELECT * FROM "` + n + `"`)
		}
		check(err)
		cols, err := r.Columns()
		check(err)
		list := []map[string]any{}
		for r.Next() {
			vals := make([]any, len(cols))
			ptrs := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			check(r.Scan(ptrs...))
			row := map[string]any{}
			for i, c := range cols {
				row[c] = vals[i]
			}
			if n == "retrieval_state" { // random per store
				row["store_id"] = "<store_id>"
			}
			list = append(list, row)
		}
		check(r.Err())
		r.Close()
		tables[n] = list
	}
	return tables
}

func check(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "fixturegen:", err)
		os.Exit(1)
	}
}

// goShape renders a return value keyed by Go field names, ignoring json tags, so the TypeScript side
// only has to map each key through tsName in test/store/normalize.ts. Unexported fields are dropped.
func goShape(v reflect.Value) any {
	switch v.Kind() {
	case reflect.Pointer, reflect.Interface:
		if v.IsNil() {
			return nil
		}
		return goShape(v.Elem())
	case reflect.Struct:
		if t, ok := v.Interface().(time.Time); ok {
			return t.Format(time.RFC3339Nano)
		}
		out := map[string]any{}
		for i := 0; i < v.NumField(); i++ {
			if f := v.Type().Field(i); f.IsExported() {
				out[f.Name] = goShape(v.Field(i))
			}
		}
		return out
	case reflect.Slice:
		if v.IsNil() {
			return nil
		}
		if v.Type().Elem().Kind() == reflect.Uint8 {
			return base64.StdEncoding.EncodeToString(v.Bytes())
		}
		out := make([]any, v.Len())
		for i := range out {
			out[i] = goShape(v.Index(i))
		}
		return out
	case reflect.Map:
		if v.IsNil() {
			return nil
		}
		out := map[string]any{}
		for _, k := range v.MapKeys() {
			out[fmt.Sprint(k.Interface())] = goShape(v.MapIndex(k))
		}
		return out
	default:
		return v.Interface()
	}
}

// unmarshalByFieldName decodes a scenario argument whose struct keys are Go field names in any case, the keys goShape
// renders; encoding/json alone reads the json tags. A key that names no field passes through unchanged.
func unmarshalByFieldName(raw json.RawMessage, into any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var generic any
	if err := dec.Decode(&generic); err != nil {
		return err
	}
	b, err := json.Marshal(renameKeys(generic, reflect.TypeOf(into).Elem()))
	if err != nil {
		return err
	}
	return json.Unmarshal(b, into)
}

// renameKeys rewrites the keys of every object bound to a struct from the Go field name to the key encoding/json reads.
func renameKeys(v any, t reflect.Type) any {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for key, val := range x {
			elem := reflect.TypeOf((*any)(nil)).Elem()
			switch t.Kind() {
			case reflect.Map:
				elem = t.Elem()
			case reflect.Struct:
				for i := 0; i < t.NumField(); i++ {
					if f := t.Field(i); f.IsExported() && strings.EqualFold(f.Name, key) {
						key, elem = f.Name, f.Type
						if tag, _, _ := strings.Cut(f.Tag.Get("json"), ","); tag != "" && tag != "-" {
							key = tag
						}
						break
					}
				}
			}
			out[key] = renameKeys(val, elem)
		}
		return out
	case []any:
		if t.Kind() == reflect.Slice || t.Kind() == reflect.Array {
			for i := range x {
				x[i] = renameKeys(x[i], t.Elem())
			}
		}
	}
	return v
}
