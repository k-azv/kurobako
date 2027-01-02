package cli

import (
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"
)

const jsonSchemaDraft202012 = "https://json-schema.org/draft/2020-12/schema"

// SchemaOrBool 表达 JSON Schema 中可为布尔值或子 Schema 的字段（如 additionalProperties）
type SchemaOrBool struct {
	Allow  *bool
	Schema *JSONSchema
}

func schemaBool(v bool) *SchemaOrBool {
	return &SchemaOrBool{Allow: &v}
}

func schemaRef(s *JSONSchema) *SchemaOrBool {
	return &SchemaOrBool{Schema: s}
}

func (s SchemaOrBool) MarshalJSON() ([]byte, error) {
	if s.Allow != nil {
		return json.Marshal(*s.Allow)
	}
	if s.Schema != nil {
		return json.Marshal(s.Schema)
	}
	return []byte("false"), nil
}

// UnmarshalJSON satisfies encoding/json when decoding DiscoverResult containing JSONSchema.
func (s *SchemaOrBool) UnmarshalJSON(data []byte) error {
	var b bool
	if err := json.Unmarshal(data, &b); err == nil {
		s.Allow = &b
		s.Schema = nil
		return nil
	}
	var nested JSONSchema
	if err := json.Unmarshal(data, &nested); err != nil {
		return err
	}
	s.Schema = &nested
	s.Allow = nil
	return nil
}

// JSONSchema 描述由 Go 响应 DTO 反射生成的 Draft 2020-12 JSON Schema
type JSONSchema struct {
	Schema               string                 `json:"$schema,omitempty"`
	Defs                 map[string]*JSONSchema `json:"$defs,omitempty"`
	Ref                  string                 `json:"$ref,omitempty"`
	Type                 string                 `json:"type,omitempty"`
	Properties           map[string]*JSONSchema `json:"properties,omitempty"`
	Required             []string               `json:"required,omitempty"`
	AdditionalProperties *SchemaOrBool          `json:"additionalProperties,omitempty"`
	Items                *JSONSchema            `json:"items,omitempty"`
	AnyOf                []*JSONSchema          `json:"anyOf,omitempty"`
}

type schemaBuilder struct {
	defs       map[string]*JSONSchema
	defTypes   map[string]reflect.Type
	namesByTyp map[reflect.Type]string
}

var schemaOrBoolType = reflect.TypeFor[SchemaOrBool]()

// GenerateOutputSchema 从具体非 any 的 Go 响应 DTO 类型反射生成 Draft 2020-12 JSON Schema
func GenerateOutputSchema(t reflect.Type) (*JSONSchema, error) {
	if t == nil {
		return nil, fmt.Errorf("response type is nil")
	}
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	if t.Kind() != reflect.Struct {
		return nil, fmt.Errorf("response type %s must be a concrete struct, got %s", t, t.Kind())
	}
	b := &schemaBuilder{
		defs:       map[string]*JSONSchema{},
		defTypes:   map[string]reflect.Type{},
		namesByTyp: map[reflect.Type]string{},
	}
	root, err := b.structSchema(t, t.String())
	if err != nil {
		return nil, err
	}
	root.Schema = jsonSchemaDraft202012
	if len(b.defs) > 0 {
		root.Defs = b.defs
	}
	return root, nil
}

func (b *schemaBuilder) defNameFor(t reflect.Type) string {
	if name, ok := b.namesByTyp[t]; ok {
		return name
	}
	base := t.Name()
	if base == "" {
		base = "Anonymous"
	}
	name := base
	if existing, taken := b.defTypes[name]; taken && existing != t {
		pkg := strings.NewReplacer("/", "_", ".", "_", "-", "_").Replace(t.PkgPath())
		name = pkg + "_" + base
	}
	b.defTypes[name] = t
	b.namesByTyp[t] = name
	return name
}

func (b *schemaBuilder) schemaFor(t reflect.Type, path string, allowNull bool) (*JSONSchema, error) {
	if t.Kind() == reflect.Pointer {
		inner, err := b.schemaFor(t.Elem(), path, false)
		if err != nil {
			return nil, err
		}
		if allowNull {
			return &JSONSchema{AnyOf: []*JSONSchema{inner, {Type: "null"}}}, nil
		}
		return inner, nil
	}
	if t == schemaOrBoolType {
		refSchema, err := b.refForStruct(reflect.TypeFor[JSONSchema](), path+".schema")
		if err != nil {
			return nil, err
		}
		return &JSONSchema{AnyOf: []*JSONSchema{{Type: "boolean"}, refSchema}}, nil
	}
	switch t.Kind() {
	case reflect.Bool:
		return &JSONSchema{Type: "boolean"}, nil
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		return &JSONSchema{Type: "integer"}, nil
	case reflect.Float32, reflect.Float64:
		return &JSONSchema{Type: "number"}, nil
	case reflect.String:
		return &JSONSchema{Type: "string"}, nil
	case reflect.Slice, reflect.Array:
		items, err := b.schemaFor(t.Elem(), path+"[]", true)
		if err != nil {
			return nil, err
		}
		return &JSONSchema{Type: "array", Items: items}, nil
	case reflect.Map:
		if t.Key().Kind() != reflect.String {
			return nil, fmt.Errorf("unsupported map key type %s at %s", t.Key(), path)
		}
		val, err := b.schemaFor(t.Elem(), path+".*", false)
		if err != nil {
			return nil, err
		}
		return &JSONSchema{Type: "object", AdditionalProperties: schemaRef(val)}, nil
	case reflect.Struct:
		if t.Name() != "" {
			return b.refForStruct(t, path)
		}
		return b.structSchema(t, path)
	case reflect.Interface:
		return nil, fmt.Errorf("untyped interface/any field is forbidden in response DTO at %s", path)
	default:
		return nil, fmt.Errorf("unsupported response DTO type %s (%s) at %s", t, t.Kind(), path)
	}
}

func (b *schemaBuilder) refForStruct(t reflect.Type, path string) (*JSONSchema, error) {
	name := b.defNameFor(t)
	if _, exists := b.defs[name]; !exists {
		// 先占位以阻断递归结构体（如 JSONSchema 自引用）导致的无限展开
		b.defs[name] = &JSONSchema{}
		s, err := b.structSchema(t, path)
		if err != nil {
			delete(b.defs, name)
			return nil, err
		}
		b.defs[name] = s
	}
	return &JSONSchema{Ref: "#/$defs/" + name}, nil
}

func (b *schemaBuilder) structSchema(t reflect.Type, path string) (*JSONSchema, error) {
	props := map[string]*JSONSchema{}
	var required []string
	if err := b.collectStructFields(t, path, props, &required); err != nil {
		return nil, err
	}
	return &JSONSchema{
		Type:                 "object",
		Properties:           props,
		Required:             required,
		AdditionalProperties: schemaBool(false),
	}, nil
}

func (b *schemaBuilder) collectStructFields(t reflect.Type, path string, props map[string]*JSONSchema, required *[]string) error {
	for i := range t.NumField() {
		field := t.Field(i)
		if !field.IsExported() {
			continue
		}
		tagName, omitEmpty, skip := parseJSONStructTag(field.Tag.Get("json"))
		if skip {
			continue
		}
		if field.Anonymous && tagName == "" {
			embedded := field.Type
			for embedded.Kind() == reflect.Pointer {
				embedded = embedded.Elem()
			}
			if embedded.Kind() == reflect.Struct {
				if err := b.collectStructFields(embedded, path+"."+field.Name, props, required); err != nil {
					return err
				}
				continue
			}
		}
		if tagName == "" {
			tagName = field.Name
		}
		allowNull := !omitEmpty && field.Type.Kind() == reflect.Pointer
		fieldSchema, err := b.schemaFor(field.Type, path+"."+field.Name, allowNull)
		if err != nil {
			return err
		}
		props[tagName] = fieldSchema
		if !omitEmpty {
			*required = append(*required, tagName)
		}
	}
	return nil
}

func parseJSONStructTag(tag string) (name string, omitEmpty, skip bool) {
	if tag == "-" {
		return "", false, true
	}
	name, rawOpts, _ := strings.Cut(tag, ",")
	if rawOpts != "" {
		opts := strings.Split(rawOpts, ",")
		omitEmpty = slices.Contains(opts, "omitempty") || slices.Contains(opts, "omitzero")
	}
	return name, omitEmpty, false
}
