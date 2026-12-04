using Legation.Examples;
using Microsoft.UI.Xaml;

namespace Legation.Todo.WinUI;

/// <summary>
/// Opens the replica (SQLite under LocalAppData) and starts syncing before the first frame,
/// so the list renders from disk at once and fills in as the server answers.
/// </summary>
public partial class App : Application
{
    private Window? _window;

    public App() => InitializeComponent();

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        var directory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Legation", "Todo");
        Directory.CreateDirectory(directory);
        var origin = new Uri(Environment.GetEnvironmentVariable("LEGATION_ORIGIN") ?? "http://localhost:8787");
        var engine = Todos.Open(origin, Path.Combine(directory, "replica.db"));
        engine.Start();

        _window = new MainWindow(engine);
        _window.Activate();
    }
}
