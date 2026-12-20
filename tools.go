// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"unicode/utf8"

	"google.golang.org/genai"
)

// The page advertises its tools (discovered through WebMCP when available).
// They become Gemini function declarations, so they are untrusted input:
// names must be on the allowlist and descriptions and schemas are capped, so
// nothing else running in the page can inject tools or long prompts.
const (
	maxTools            = 32
	maxDescriptionRunes = 1024
	maxSchemaBytes      = 8 << 10
)

var toolNamePattern = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)

// allowedTools are the tool names this app's page registers.
var allowedTools = map[string]bool{
	"list_assets": true, "select_asset": true, "describe_board": true, "upload_image": true, "delete_asset": true, "clear_board": true,
	"generate_image": true, "edit_image": true,
	"crop_image": true, "resize_image": true, "rotate_flip_image": true, "adjust_image": true,
	"filter_image": true, "add_text": true, "combine_images": true, "make_animation": true,
	"convert_image": true,
}

// pageTool is a tool as the page sends it (WebMCP shape).
type pageTool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"inputSchema"`
}

// toolDeclarations validates page tools and converts them for Gemini Live.
// Invalid tools are reported, not fatal, so one bad tool doesn't end a session.
func toolDeclarations(tools []pageTool) ([]*genai.FunctionDeclaration, []string) {
	var decls []*genai.FunctionDeclaration
	var rejected []string
	seen := map[string]bool{}
	for _, t := range tools {
		t.InputSchema = unwrapSchema(t.InputSchema)
		if len(decls) == maxTools {
			rejected = append(rejected, t.Name+": too many tools")
			continue
		}
		if err := validateTool(t); err != nil {
			rejected = append(rejected, fmt.Sprintf("%s: %v", truncate(t.Name, 64), err))
			continue
		}
		if seen[t.Name] {
			rejected = append(rejected, t.Name+": duplicate")
			continue
		}
		seen[t.Name] = true
		decl := &genai.FunctionDeclaration{Name: t.Name, Description: t.Description}
		if len(t.InputSchema) > 0 && string(t.InputSchema) != "null" {
			var schema map[string]any
			_ = json.Unmarshal(t.InputSchema, &schema) // validated above
			decl.ParametersJsonSchema = schema
		}
		decls = append(decls, decl)
	}
	return decls, rejected
}

// unwrapSchema accepts a schema sent as a JSON string holding an object:
// Chrome 154's WebMCP getTools() returns inputSchema as a string, and a page
// may forward it as is.
func unwrapSchema(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '"' {
		return raw
	}
	var inner string
	if err := json.Unmarshal(trimmed, &inner); err != nil {
		return raw
	}
	return json.RawMessage(inner)
}

func validateTool(t pageTool) error {
	if !toolNamePattern.MatchString(t.Name) {
		return fmt.Errorf("invalid name")
	}
	if !allowedTools[t.Name] {
		return fmt.Errorf("not on the allowlist")
	}
	if utf8.RuneCountInString(t.Description) > maxDescriptionRunes {
		return fmt.Errorf("description longer than %d characters", maxDescriptionRunes)
	}
	if len(t.InputSchema) > maxSchemaBytes {
		return fmt.Errorf("schema larger than %d bytes", maxSchemaBytes)
	}
	if len(t.InputSchema) > 0 && string(t.InputSchema) != "null" {
		var schema map[string]any
		if err := json.Unmarshal(t.InputSchema, &schema); err != nil {
			return fmt.Errorf("schema is not a JSON object")
		}
		if typ, _ := schema["type"].(string); typ != "object" {
			return fmt.Errorf(`schema type must be "object"`)
		}
	}
	return nil
}
