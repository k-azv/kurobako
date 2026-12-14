package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/egoist/mygo"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/locales"
)

type desktopFiles struct {
	window *mygo.Window
}

func (files *desktopFiles) ReadClipboardMedia(ctx context.Context) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, platform.WireError(err)
	}
	paths, err := mygo.Clipboard.ReadFiles()
	if err == nil && len(paths) > 0 {
		media := make([]string, 0, len(paths))
		for _, path := range paths {
			info, statErr := os.Stat(path)
			if statErr == nil && info.Mode().IsRegular() && isClipboardMediaPath(path) {
				media = append(media, path)
			}
		}
		return media, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, platform.WireError(err)
	}
	image := mygo.Clipboard.ReadImage()
	if len(image) == 0 {
		return []string{}, nil
	}
	file, err := os.CreateTemp("", "kurobako-clipboard-*.png")
	if err != nil {
		return nil, platform.WireError(err)
	}
	path := file.Name()
	if _, err := file.Write(image); err != nil {
		_ = file.Close()
		_ = os.Remove(path)
		return nil, platform.WireError(err)
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(path)
		return nil, platform.WireError(err)
	}
	return []string{path}, nil
}

func isClipboardMediaPath(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".avif", ".bmp", ".flac", ".gif", ".jpeg", ".jpg", ".m4a",
		".mkv", ".mov", ".mp3", ".mp4", ".ogg", ".opus", ".png",
		".wav", ".webm", ".webp":
		return true
	default:
		return false
	}
}

func (files *desktopFiles) ChooseImage(ctx context.Context) (string, error) {
	return files.chooseMedia(ctx, "image")
}

func (files *desktopFiles) ChooseMedia(ctx context.Context) (string, error) {
	return files.chooseMedia(ctx, "")
}

func (files *desktopFiles) chooseMedia(ctx context.Context, kind string) (string, error) {
	title, filters := mediaDialogSpec(appMessages(), kind)
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:  files.window,
		Title:   title,
		Filters: filters,
	})
	if err != nil {
		return "", platform.WireError(err)
	}
	if err := ctx.Err(); err != nil {
		return "", platform.WireError(err)
	}
	if len(paths) == 0 {
		return "", nil
	}
	return paths[0], nil
}

func (files *desktopFiles) ChooseExportPath(ctx context.Context, suggestedName string) (string, error) {
	suggestedName = filepath.Base(strings.TrimSpace(suggestedName))
	if suggestedName == "" || suggestedName == "." {
		suggestedName = "image.png"
	}
	path, err := mygo.Dialog.Save(saveDialogSpec(appMessages(), files.window, suggestedName))
	if err != nil {
		return "", platform.WireError(err)
	}
	if err := ctx.Err(); err != nil {
		return "", platform.WireError(err)
	}
	return path, nil
}

func saveDialogSpec(msgs locales.Messages, parent *mygo.Window, defaultPath string) mygo.SaveDialogOptions {
	return mygo.SaveDialogOptions{
		Parent:      parent,
		Title:       msgs.ShellFileDialogSaveMedia(),
		DefaultPath: defaultPath,
	}
}

func mediaDialogSpec(msgs locales.Messages, kind string) (string, []mygo.FileFilter) {
	if kind == "image" {
		return msgs.ShellFileDialogChooseImage(), imageDialogFilters(msgs)
	}
	return msgs.ShellFileDialogChooseMedia(), mediaDialogFilters(msgs)
}

func imageDialogFilters(msgs locales.Messages) []mygo.FileFilter {
	return []mygo.FileFilter{
		{
			Name:       msgs.ShellFileFilterImages(),
			Extensions: []string{"png", "jpg", "jpeg", "gif"},
			MIMETypes:  []string{"image/png", "image/jpeg", "image/gif"},
		},
		{
			Name:       msgs.ShellFileFilterAllFiles(),
			Extensions: []string{"*"},
		},
	}
}

func mediaDialogFilters(msgs locales.Messages) []mygo.FileFilter {
	return []mygo.FileFilter{
		{
			Name:       msgs.ShellFileFilterMedia(),
			Extensions: []string{"png", "jpg", "jpeg", "gif", "mp4", "webm", "wav", "mp3", "ogg", "flac"},
			MIMETypes: []string{
				"image/png", "image/jpeg", "image/gif",
				"video/mp4", "video/webm",
				"audio/wav", "audio/mpeg", "audio/ogg", "audio/flac",
			},
		},
		{
			Name:       msgs.ShellFileFilterImages(),
			Extensions: []string{"png", "jpg", "jpeg", "gif"},
			MIMETypes:  []string{"image/png", "image/jpeg", "image/gif"},
		},
		{
			Name:       msgs.ShellFileFilterVideos(),
			Extensions: []string{"mp4", "webm"},
			MIMETypes:  []string{"video/mp4", "video/webm"},
		},
		{
			Name:       msgs.ShellFileFilterAudio(),
			Extensions: []string{"wav", "mp3", "ogg", "flac"},
			MIMETypes:  []string{"audio/wav", "audio/mpeg", "audio/ogg", "audio/flac"},
		},
		{
			Name:       msgs.ShellFileFilterAllFiles(),
			Extensions: []string{"*"},
		},
	}
}
