package es.alexcloudweb.nocturne.widget;

/** Synced-lyrics home-screen widget (see res/xml/nocturne_widget_lyrics.xml). */
public final class LyricsWidgetProvider extends NocturneWidgetProvider {
    @Override
    WidgetRenderer.Kind kind() {
        return WidgetRenderer.Kind.LYRICS;
    }
}
