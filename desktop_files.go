package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/egoist/mygo"
)

type desktopFiles struct {
	window *mygo.Window
}

func (files *desktopFiles) ReadClipboardMedia(ctx context.Context) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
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
		return nil, err
	}
	image := mygo.Clipboard.ReadImage()
	if len(image) == 0 {
		return []string{}, nil
	}
	file, err := os.CreateTemp("", "kurobako-clipboard-*.png")
	if err != nil {
		return nil, err
	}
	path := file.Name()
	if _, err := file.Write(image); err != nil {
		_ = file.Close()
		_ = os.Remove(path)
		return nil, err
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(path)
		return nil, err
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
	title, filters := mediaDialogSpec(kind)
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:  files.window,
		Title:   title,
		Filters: filters,
	})
	if err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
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
	path, err := mygo.Dialog.Save(mygo.SaveDialogOptions{
		Parent:      files.window,
		Title:       "另存媒体",
		DefaultPath: suggestedName,
	})
	if err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return path, nil
}

func mediaDialogSpec(kind string) (string, []mygo.FileFilter) {
	if kind == "image" {
		return "选择图片", imageDialogFilters()
	}
	return "选择媒体", mediaDialogFilters()
}

func imageDialogFilters() []mygo.FileFilter {
	return []mygo.FileFilter{
		{
			Name:       "图片",
			Extensions: []string{"png", "jpg", "jpeg", "gif"},
			MIMETypes:  []string{"image/png", "image/jpeg", "image/gif"},
		},
		{
			Name:       "所有文件",
			Extensions: []string{"*"},
		},
	}
}

func mediaDialogFilters() []mygo.FileFilter {
	return []mygo.FileFilter{
		{
			Name:       "媒体文件",
			Extensions: []string{"png", "jpg", "jpeg", "gif", "mp4", "webm", "wav", "mp3", "ogg", "flac"},
			MIMETypes: []string{
				"image/png", "image/jpeg", "image/gif",
				"video/mp4", "video/webm",
				"audio/wav", "audio/mpeg", "audio/ogg", "audio/flac",
			},
		},
		{
			Name:       "图片",
			Extensions: []string{"png", "jpg", "jpeg", "gif"},
			MIMETypes:  []string{"image/png", "image/jpeg", "image/gif"},
		},
		{
			Name:       "视频",
			Extensions: []string{"mp4", "webm"},
			MIMETypes:  []string{"video/mp4", "video/webm"},
		},
		{
			Name:       "音频",
			Extensions: []string{"wav", "mp3", "ogg", "flac"},
			MIMETypes:  []string{"audio/wav", "audio/mpeg", "audio/ogg", "audio/flac"},
		},
		{
			Name:       "所有文件",
			Extensions: []string{"*"},
		},
	}
}
