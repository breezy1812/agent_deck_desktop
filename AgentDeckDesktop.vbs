' Agent Deck Desktop - hidden launcher (starts AgentDeckDesktop.ps1 without a console window).
' Arguments are passed through, e.g. "-Background" for the login-time start.
Option Explicit
Dim sh, fso, dir, ps, args, i
Set sh  = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
ps  = sh.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
args = ""
For i = 0 To WScript.Arguments.Count - 1
  args = args & " " & WScript.Arguments(i)
Next
sh.Run """" & ps & """ -NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File """ & dir & "\AgentDeckDesktop.ps1""" & args, 0, False
