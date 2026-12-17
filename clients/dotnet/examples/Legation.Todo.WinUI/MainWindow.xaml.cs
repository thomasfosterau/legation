using Legation.Client;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Windows.System;

namespace Legation.Examples.WinUI;

/// <summary>
/// The todo list over a <see cref="LiveQuery{T}"/>: every write is an optimistic mutation that
/// shows at once, and server changes arrive through pokes without any local action.
/// </summary>
public sealed partial class MainWindow : Window
{
    private readonly SyncEngine _engine;
    private LiveQuery<Todo>? _todos;

    public MainWindow(SyncEngine engine)
    {
        _engine = engine;
        InitializeComponent();
        Show(done: null);

        // Engine events arrive on background threads; the UI updates on its own.
        _engine.StatusChanged += (_, _) => DispatcherQueue.TryEnqueue(UpdateStatus);
        _engine.Changed += (_, _) => DispatcherQueue.TryEnqueue(UpdatePending);
        _engine.Rejected += (_, rejected) => DispatcherQueue.TryEnqueue(() => ShowRejected(rejected));
        UpdateStatus();
        UpdatePending();

        Closed += async (_, _) =>
        {
            _todos?.Dispose();
            await _engine.DisposeAsync();
        };
    }

    private void Show(bool? done)
    {
        _todos?.Dispose();
        // Created on the UI thread, so its updates are posted back here.
        _todos = _engine.Query(done);
        TodoList.ItemsSource = _todos.Items;
    }

    private void OnFilterChanged(SelectorBar sender, SelectorBarSelectionChangedEventArgs args) =>
        Show((sender.SelectedItem?.Tag as string) switch
        {
            "active" => false,
            "completed" => true,
            _ => null,
        });

    private void OnAdd(object sender, RoutedEventArgs e)
    {
        var title = NewTitle.Text.Trim();
        if (title.Length == 0) return;
        _engine.Add(title);
        NewTitle.Text = string.Empty;
    }

    private void OnNewTitleKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Enter) OnAdd(sender, e);
    }

    private void OnToggle(object sender, RoutedEventArgs e)
    {
        if (sender is CheckBox { Tag: Todo todo }) _engine.Toggle(todo);
    }

    private void OnRemove(object sender, RoutedEventArgs e)
    {
        if (sender is Button { Tag: string id }) _engine.Remove(id);
    }

    private void UpdateStatus()
    {
        (StatusBar.Severity, StatusBar.Title, StatusBar.Message, StatusBar.IsOpen) = _engine.Status switch
        {
            SyncStatus.Online => (InfoBarSeverity.Success, "Synced", string.Empty, false),
            SyncStatus.Offline => (InfoBarSeverity.Warning, "Offline", "Changes are saved on this device and will sync when the server is back.", true),
            SyncStatus.UpdateNeeded => (InfoBarSeverity.Error, "Update needed", "The server no longer accepts this version of the app.", true),
            SyncStatus.Refused => (InfoBarSeverity.Error, "Sync refused", _engine.LastError?.Message ?? string.Empty, true),
            _ => (InfoBarSeverity.Informational, "Connecting", string.Empty, true),
        };
    }

    private void UpdatePending()
    {
        var pending = _engine.PendingCount;
        PendingBadge.Value = pending;
        PendingBadge.Visibility = pending > 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private void ShowRejected(RejectedMutation rejected)
    {
        StatusBar.Severity = InfoBarSeverity.Error;
        StatusBar.Title = "A change was refused";
        StatusBar.Message = rejected.Reason;
        StatusBar.IsClosable = true;
        StatusBar.IsOpen = true;
    }
}
