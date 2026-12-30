Option Explicit
' Silent launcher: start node with hidden window, then open browser.
' All strings are ASCII on purpose so encoding never matters.
Dim fso, sh, nodeExe, port, projDir, cmd, url
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
projDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = projDir

port = "8787"
Dim pf
If fso.FileExists(projDir & "\data\port.txt") Then
  Set pf = fso.OpenTextFile(projDir & "\data\port.txt", 1, True)
  If Not pf.AtEndOfStream Then
    Dim pv
    pv = Trim(pf.ReadLine())
    If IsNumeric(pv) Then port = pv
  End If
  pf.Close
End If

nodeExe = ""
If fso.FileExists("C:\Users\Administrator\.workbuddy\binaries\node\versions\22.23.4-6\node.exe") Then
  nodeExe = "C:\Users\Administrator\.workbuddy\binaries\node\versions\22.23.4-6\node.exe"
Else
  Dim paths, p, candidate
  paths = Split(sh.ExpandEnvironmentStrings("%PATH%"), ";")
  For Each p In paths
    candidate = Trim(p) & "\node.exe"
    If fso.FileExists(candidate) Then
      nodeExe = candidate
      Exit For
    End If
  Next
End If
If nodeExe = "" Then nodeExe = "node"

' Launch node directly with a hidden window (window style 0).
' No shell wrapper: this folder has a Chinese name, so a shell with redirection
' fails under codepage 936. The server writes its own log to data/server.log.
cmd = """" & nodeExe & """ --experimental-sqlite """ & projDir & "\server\index.js"""
url = "http://127.0.0.1:" & port

On Error Resume Next
sh.Run cmd, 0, False
If Err.Number <> 0 Then
  MsgBox "Failed to start service: " & Err.Description, 16, "LiveSrc"
  WScript.Quit 1
End If
On Error GoTo 0

' Wait until the service answers /api/health, then open the browser.
' This avoids "connection refused" on slow first starts.
Dim http, i, ready
ready = False
For i = 1 To 40
  On Error Resume Next
  Set http = CreateObject("MSXML2.XMLHTTP")
  http.Open "GET", url & "/api/health", False
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then ready = True
  End If
  Err.Clear
  On Error GoTo 0
  If ready Then Exit For
  WScript.Sleep 500
Next
sh.Run url, 1, False
