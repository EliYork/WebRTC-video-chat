' Local source preview only. Starts hidden helper processes and a new client
' window when the user double-clicks. Closing that window stops its services.
Option Explicit
Dim shell, fs, scriptPath
Set shell = CreateObject("WScript.Shell")
Set fs = CreateObject("Scripting.FileSystemObject")
scriptPath = fs.GetAbsolutePathName(fs.BuildPath(fs.GetParentFolderName(WScript.ScriptFullName), "..\..\scripts\preview-desktop.mjs"))
Dim command
command = "node.exe """ & scriptPath & """"
If WScript.Arguments.Count > 0 Then
    If WScript.Arguments(0) = "--about" Then command = command & " --about"
End If
shell.Run command, 0, False
