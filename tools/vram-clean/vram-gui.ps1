<#
  vram-gui.ps1 —— VRAM Clean 图形界面（WPF，.NET 自带，不需要装任何东西）
  逻辑全部来自 vram-lib.ps1，和 CLI 完全同一套。
  启动：显存管家.vbs（无控制台窗口）或  powershell -Sta -File vram-gui.ps1
#>

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName System.Windows.Forms

$libPath = Join-Path $PSScriptRoot 'vram-lib.ps1'
. $libPath

$script:Xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="VRAM Clean · 显存管家" Height="760" Width="1040"
        MinHeight="620" MinWidth="880"
        WindowStartupLocation="CenterScreen"
        Background="#0F1319" Foreground="#E6EDF3"
        FontFamily="Microsoft YaHei UI" FontSize="13">
  <Window.Resources>
    <Style x:Key="Flat" TargetType="Button">
      <Setter Property="Foreground" Value="#E6EDF3"/>
      <Setter Property="Background" Value="#1E2632"/>
      <Setter Property="BorderThickness" Value="0"/>
      <Setter Property="Padding" Value="16,9"/>
      <Setter Property="Margin" Value="0,0,8,8"/>
      <Setter Property="FontSize" Value="13"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}" CornerRadius="7" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="Background" Value="#2B3648"/>
              </Trigger>
              <Trigger Property="IsPressed" Value="True">
                <Setter TargetName="bd" Property="Opacity" Value="0.65"/>
              </Trigger>
              <Trigger Property="IsEnabled" Value="False">
                <Setter TargetName="bd" Property="Opacity" Value="0.35"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>

  <Grid Margin="16">
    <Grid.RowDefinitions>
      <RowDefinition Height="Auto"/>
      <RowDefinition Height="*"/>
      <RowDefinition Height="Auto"/>
      <RowDefinition Height="188"/>
    </Grid.RowDefinitions>

    <!-- 顶部显存条 -->
    <Border Grid.Row="0" Background="#161B23" CornerRadius="10" Padding="18,14" Margin="0,0,0,12">
      <Grid>
        <Grid.RowDefinitions>
          <RowDefinition Height="Auto"/>
          <RowDefinition Height="Auto"/>
          <RowDefinition Height="Auto"/>
        </Grid.RowDefinitions>
        <Grid Grid.Row="0">
          <TextBlock x:Name="txtGpu" FontSize="15" Foreground="#8FA3B8" Text="正在读取显卡…"/>
          <TextBlock x:Name="txtRight" HorizontalAlignment="Right" FontSize="12" Foreground="#5F7086" Text=""/>
        </Grid>
        <StackPanel Grid.Row="1" Orientation="Horizontal" Margin="0,8,0,6">
          <TextBlock x:Name="txtUsed" FontSize="30" FontWeight="Bold" Foreground="#FFFFFF" Text="0"/>
          <TextBlock x:Name="txtTotal" FontSize="15" Foreground="#7A8A9E" VerticalAlignment="Bottom" Margin="6,0,0,6" Text="/ 0 MB"/>
          <TextBlock x:Name="txtFree" FontSize="14" Foreground="#4ADE80" VerticalAlignment="Bottom" Margin="22,0,0,7" Text="空闲 0 MB"/>
        </StackPanel>
        <ProgressBar x:Name="pbVram" Grid.Row="2" Height="12" Minimum="0" Maximum="100"
                     Background="#1E2632" BorderThickness="0" Foreground="#4ADE80"/>
      </Grid>
    </Border>

    <!-- 进程列表 -->
    <Border Grid.Row="1" Background="#161B23" CornerRadius="10" Padding="12,10,12,6">
      <Grid>
        <Grid.RowDefinitions>
          <RowDefinition Height="Auto"/>
          <RowDefinition Height="*"/>
        </Grid.RowDefinitions>
        <Grid Grid.Row="0" Margin="6,0,6,6">
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="34"/>
            <ColumnDefinition Width="280"/>
            <ColumnDefinition Width="110"/>
            <ColumnDefinition Width="*"/>
          </Grid.ColumnDefinitions>
          <TextBlock Grid.Column="1" Text="进程" Foreground="#5F7086" FontSize="12"/>
          <TextBlock Grid.Column="2" Text="显存" Foreground="#5F7086" FontSize="12" TextAlignment="Right"/>
          <TextBlock Grid.Column="3" Text="说明" Foreground="#5F7086" FontSize="12" Margin="16,0,0,0"/>
        </Grid>
        <TextBlock x:Name="txtSel" Grid.Row="0" HorizontalAlignment="Right" VerticalAlignment="Center"
                   Text="未勾选" Foreground="#8FA3B8" FontSize="12" Margin="0,0,8,0"/>
        <ListBox x:Name="lstProc" Grid.Row="1" Background="Transparent" BorderThickness="0"
                 Foreground="#E6EDF3" Focusable="False"
                 ScrollViewer.HorizontalScrollBarVisibility="Disabled">
          <ListBox.ItemContainerStyle>
            <Style TargetType="ListBoxItem">
              <Setter Property="Template">
                <Setter.Value>
                  <ControlTemplate TargetType="ListBoxItem">
                    <Border Background="Transparent" Padding="0,3">
                      <ContentPresenter/>
                    </Border>
                  </ControlTemplate>
                </Setter.Value>
              </Setter>
            </Style>
          </ListBox.ItemContainerStyle>
          <ListBox.ItemTemplate>
            <DataTemplate>
              <Grid>
                <Grid.ColumnDefinitions>
                  <ColumnDefinition Width="34"/>
                  <ColumnDefinition Width="280"/>
                  <ColumnDefinition Width="110"/>
                  <ColumnDefinition Width="*"/>
                </Grid.ColumnDefinitions>
                <CheckBox Grid.Column="0" IsChecked="{Binding IsChecked, Mode=TwoWay}"
                          IsEnabled="{Binding CanCheck}" VerticalAlignment="Center"/>
                <TextBlock Grid.Column="1" Text="{Binding Name}" Foreground="{Binding FG}" VerticalAlignment="Center"/>
                <TextBlock Grid.Column="2" Text="{Binding MBText}" Foreground="{Binding FG}"
                           TextAlignment="Right" VerticalAlignment="Center"/>
                <TextBlock Grid.Column="3" Text="{Binding Note}" Foreground="#5F7086"
                           Margin="16,0,0,0" VerticalAlignment="Center"/>
              </Grid>
            </DataTemplate>
          </ListBox.ItemTemplate>
        </ListBox>
      </Grid>
    </Border>

    <!-- 按钮区 -->
    <WrapPanel Grid.Row="2" Margin="0,12,0,0">
      <Button x:Name="btnClose" Style="{StaticResource Flat}" Background="#1B7A45" Foreground="#EAFFF2"
              Content="关闭勾选的程序"/>
      <Button x:Name="btnAll" Style="{StaticResource Flat}" Content="关闭全部可关"/>
      <Button x:Name="btnFree" Style="{StaticResource Flat}" Content="卸载模型缓存"/>
      <Button x:Name="btnDwm" Style="{StaticResource Flat}" Content="重启桌面合成器"/>
      <Button x:Name="btnPurge" Style="{StaticResource Flat}" Background="#7F2B2B" Foreground="#FFE9E9"
              Content="彻底清空显存"/>
      <Button x:Name="btnRefresh" Style="{StaticResource Flat}" Content="刷新"/>
      <Button x:Name="btnKeepAdd" Style="{StaticResource Flat}" Content="加入保留"/>
      <Button x:Name="btnKeepDel" Style="{StaticResource Flat}" Content="移出保留"/>
      <Button x:Name="btnKeepFile" Style="{StaticResource Flat}" Content="打开名单"/>
    </WrapPanel>

    <!-- 日志 -->
    <Border Grid.Row="3" Background="#0B0E13" CornerRadius="10" Padding="10,8">
      <Grid>
        <Grid.RowDefinitions>
          <RowDefinition Height="Auto"/>
          <RowDefinition Height="*"/>
        </Grid.RowDefinitions>
        <TextBlock Grid.Row="0" Text="日志" Foreground="#5F7086" FontSize="12" Margin="2,0,0,4"/>
        <TextBox x:Name="txtLog" Grid.Row="1" Background="Transparent" BorderThickness="0"
                 Foreground="#9FB3C8" FontFamily="Consolas" FontSize="12"
                 IsReadOnly="True" AcceptsReturn="True" TextWrapping="NoWrap"
                 VerticalScrollBarVisibility="Auto" HorizontalScrollBarVisibility="Auto"/>
      </Grid>
    </Border>
  </Grid>
</Window>
'@

try {
    $win = [Windows.Markup.XamlReader]::Parse($script:Xaml)
} catch {
    $msg = 'XAML 解析失败: ' + $_.Exception.Message
    Write-Host $msg -ForegroundColor Red
    [System.Windows.Forms.MessageBox]::Show($msg, 'VRAM Clean')
    return
}

$bc = New-Object Windows.Media.BrushConverter
function C([string]$hex) { return $bc.ConvertFromString($hex) }
$script:BrOk    = C '#4ADE80'
$script:BrWarn  = C '#FBBF24'
$script:BrBad   = C '#F87171'
$script:BrClose = C '#7FD1FF'
$script:BrKeep  = C '#C792EA'
$script:BrSys   = C '#66788D'
$script:BrOther = C '#E6EDF3'

$script:LogBox = $win.FindName('txtLog')
$script:Rows   = New-Object System.Collections.ObjectModel.ObservableCollection[object]
$win.FindName('lstProc').ItemsSource = $script:Rows

Set-LogSink {
    param($m, $c)
    if ($script:LogBox -eq $null) { return }
    $script:LogBox.AppendText(('{0}  {1}' -f (Get-Date -Format 'HH:mm:ss'), $m) + "`r`n")
    $script:LogBox.ScrollToEnd()
}

function Pump { [System.Windows.Forms.Application]::DoEvents() }

function Update-Top {
    $gi = Get-GpuInfo
    $script:LastGi = $gi
    $win.FindName('txtGpu').Text = $gi.Name + '   ·   驱动 ' + $gi.Driver
    $pct = 0
    if ($gi.TotalMB -gt 0) { $pct = [math]::Round($gi.UsedMB * 100.0 / $gi.TotalMB, 1) }
    $win.FindName('txtUsed').Text = [string]$gi.UsedMB
    $win.FindName('txtTotal').Text = ('/ {0} MB' -f $gi.TotalMB)
    $win.FindName('txtFree').Text = ('空闲 {0} MB   ({1}%)' -f $gi.FreeMB, $pct)
    $pb = $win.FindName('pbVram')
    $pb.Value = [double]$pct
    if ($pct -ge 85) { $pb.Foreground = $script:BrBad }
    elseif ($pct -ge 60) { $pb.Foreground = $script:BrWarn }
    else { $pb.Foreground = $script:BrOk }
    $adm = '普通权限'
    if (Test-Admin) { $adm = '管理员' }
    $win.FindName('txtRight').Text = ('保留名单 {0} 项   ·   {1}' -f $script:KeepList.Count, $adm)
}

function Update-List {
    $keepChecked = @{}
    foreach ($r in $script:Rows) { if ($r.IsChecked -eq $true) { $keepChecked[$r.Name] = $true } }
    $res = Get-VramProcs -Top 60
    $script:Rows.Clear()
    foreach ($p in $res.Rows) {
        $can = $true
        $note = ''
        $fg = $script:BrOther
        if ($p.Tag -eq 'system') { $can = $false; $note = '系统 / 驱动，不关'; $fg = $script:BrSys }
        elseif ($p.Tag -eq 'keep') { $note = '在保留名单里'; $fg = $script:BrKeep }
        elseif ($p.Tag -eq 'closable') { $note = '可关'; $fg = $script:BrClose }
        $script:Rows.Add([pscustomobject]@{
            Name      = $p.Name
            MB        = $p.MB
            MBText    = ('{0:N0} MB' -f $p.MB)
            Tag       = $p.Tag
            Note      = $note
            FG        = $fg
            CanCheck  = $can
            IsChecked = [bool]$keepChecked[$p.Name]
        })
    }
    foreach ($b in $res.Bogus) {
        $script:Rows.Add([pscustomobject]@{
            Name = $b.Name; MB = $b.MB; MBText = ('{0:N0} MB' -f $b.MB); Tag = 'bogus'
            Note = '驱动计数异常，已跳过'; FG = $script:BrSys; CanCheck = $false; IsChecked = $false
        })
    }
    Update-Sel
}

function Get-Checked {
    return @($script:Rows | Where-Object { $_.IsChecked -eq $true -and $_.Tag -ne 'bogus' } | ForEach-Object { $_.Name })
}

function Update-Sel {
    $sel = @($script:Rows | Where-Object { $_.IsChecked -eq $true -and $_.Tag -ne 'bogus' })
    if ($sel.Count -eq 0) { $win.FindName('txtSel').Text = '未勾选' }
    else {
        $mb = ($sel | Measure-Object -Property MB -Sum).Sum
        $win.FindName('txtSel').Text = ('已勾选 {0} 项 · 约 {1:N0} MB' -f $sel.Count, $mb)
    }
}

$toggleHandler = [System.Windows.RoutedEventHandler]{
    param($s, $e)
    [void][Windows.Threading.Dispatcher]::CurrentDispatcher.BeginInvoke(
        [Windows.Threading.DispatcherPriority]::Background, [action]{ Update-Sel })
}
$win.AddHandler([System.Windows.Controls.Primitives.ToggleButton]::CheckedEvent, $toggleHandler)
$win.AddHandler([System.Windows.Controls.Primitives.ToggleButton]::UncheckedEvent, $toggleHandler)

function Refresh-All { Update-Top; Update-List; Update-Top }

# ---------------------------------------------------------------- 事件
$win.FindName('btnRefresh').Add_Click({
    try { Refresh-All; Log '  已刷新' 'DarkGray' } catch { Log ('  刷新失败：' + $_.Exception.Message) 'Red' }
})

$win.FindName('btnClose').Add_Click({
    $names = Get-Checked
    if ($names.Count -eq 0) { Log '  没勾选任何程序（左边小方框打勾）' 'DarkYellow'; return }
    Log ('  开始关闭：' + ($names -join ', ')) 'Cyan'
    Pump
    try { Invoke-Plan -Names $names -Hard } catch { Log ('  出错：' + $_.Exception.Message) 'Red' }
    Refresh-All
})

$win.FindName('btnAll').Add_Click({
    $plan = Get-ClosePlan
    if ($plan.Count -eq 0) { Log '  没有可关的程序' 'DarkGray'; return }
    $names = @($plan | ForEach-Object { $_.Name })
    $sum = ($plan | Measure-Object -Property MB -Sum).Sum
    $ans = [System.Windows.Forms.MessageBox]::Show(
        ('将关闭 {0} 个程序（约 {1} MB）：{2}' -f $names.Count, $sum, ($names -join ', ')),
        '确认', 'YesNo', 'Question')
    if ($ans -ne 'Yes') { Log '  已取消' 'DarkGray'; return }
    Pump
    try { Invoke-Plan -Names $names -Hard } catch { Log ('  出错：' + $_.Exception.Message) 'Red' }
    Refresh-All
})

$win.FindName('btnFree').Add_Click({
    Log '  请求 ComfyUI 卸载模型…' 'Cyan'
    Pump
    try { $null = Invoke-ComfyFree } catch { Log ('  出错：' + $_.Exception.Message) 'Red' }
    Start-Sleep -Milliseconds 400
    Refresh-All
})

$win.FindName('btnDwm').Add_Click({
    $ans = [System.Windows.Forms.MessageBox]::Show(
        '将结束 dwm.exe 让系统重建桌面合成器，屏幕会黑闪 1~2 秒。继续？', '确认', 'YesNo', 'Question')
    if ($ans -ne 'Yes') { return }
    Log '  重启 dwm…' 'Cyan'
    Pump
    try { Invoke-DwmRestart } catch { Log ('  出错：' + $_.Exception.Message) 'Red' }
    Start-Sleep -Milliseconds 600
    Refresh-All
})

$win.FindName('btnPurge').Add_Click({
    if (-not (Test-Admin)) {
        $ans = [System.Windows.Forms.MessageBox]::Show(
            '"彻底清空"要禁用再启用显卡适配器，需要管理员权限。现在用管理员身份重开这个界面？', '需要管理员', 'YesNo', 'Question')
        if ($ans -eq 'Yes') {
            $argsList = @('-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ('"' + $PSCommandPath + '"'))
            try { Start-Process powershell -Verb RunAs -ArgumentList $argsList -ErrorAction Stop; $win.Close() }
            catch { Log ('  提权被拒：' + $_.Exception.Message) 'Red' }
        }
        return
    }
    $ans = [System.Windows.Forms.MessageBox]::Show(
        "会禁用再启用显卡适配器，屏幕黑闪 3~5 秒，所有硬件加速程序（浏览器/QQ）会掉一次上下文并自己重建。`r`n独占全屏的游戏请先关掉。继续？",
        '彻底清空显存', 'YesNo', 'Warning')
    if ($ans -ne 'Yes') { Log '  已取消' 'DarkGray'; return }
    Log '  开始重置显示适配器…' 'Cyan'
    Pump
    $win.FindName('btnPurge').IsEnabled = $false
    try { Invoke-Purge -NoCountdown } catch { Log ('  出错：' + $_.Exception.Message) 'Red' }
    $win.FindName('btnPurge').IsEnabled = $true
    Pump
    Refresh-All
})

$win.FindName('btnKeepAdd').Add_Click({
    $names = Get-Checked
    if ($names.Count -eq 0) { Log '  先勾选要保留的程序' 'DarkYellow'; return }
    $null = Add-Keep $names
    Refresh-All
})

$win.FindName('btnKeepDel').Add_Click({
    $names = Get-Checked
    if ($names.Count -eq 0) { Log '  先勾选要移出保留的程序' 'DarkYellow'; return }
    foreach ($n in $names) { $null = Remove-Keep $n }
    Refresh-All
})

$win.FindName('btnKeepFile').Add_Click({
    try { Start-Process notepad -ArgumentList ('"' + $script:KeepFile + '"') }
    catch { Log ('  打开失败：' + $_.Exception.Message) 'Red' }
})

# ---------------------------------------------------------------- 定时刷新
$script:Tick = 0
$timer = New-Object Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromSeconds(3)
$timer.Add_Tick({
    $script:Tick++
    try { Update-Top } catch { }
    if (($script:Tick % 5) -eq 0) {
        $anyChecked = @($script:Rows | Where-Object { $_.IsChecked -eq $true }).Count -gt 0
        if (-not $anyChecked) { try { Update-List } catch { } }
    }
})
$timer.Start()
$win.Add_Closed({ try { $timer.Stop() } catch { } })

# ---------------------------------------------------------------- 启动
Log '  VRAM Clean 就绪。勾选左边方框 → 点"关闭勾选的程序"；不想被关的勾上后点"加入保留"。' 'DarkCyan'
try { Refresh-All } catch { Log ('  初始化失败：' + $_.Exception.Message) 'Red' }
[void]$win.ShowDialog()
